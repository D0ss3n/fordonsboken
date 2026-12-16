import { createHash, randomBytes } from 'node:crypto';
import { createGzip } from 'node:zlib';
import { finished } from 'node:stream/promises';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getMessaging } from 'firebase-admin/messaging';
import { FieldValue, Timestamp, getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { setGlobalOptions } from 'firebase-functions/v2';
import { onInit } from 'firebase-functions/v2/core';
import { HttpsError, onCall, onRequest } from 'firebase-functions/v2/https';
import { defineSecret } from 'firebase-functions/params';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { FEEDBACK_STATUSES, feedbackNoticeContent, gmailRawMessage, mayAccessFeedbackInbox, normalizeFeedback } from './feedback-utils.js';

let db;
let adminAuth;
let bucket;

onInit(() => {
  if (getApps().length === 0) initializeApp();
  db = getFirestore();
  adminAuth = getAuth();
  bucket = getStorage().bucket();
});
const TRANSFER_LIFETIME_MS = 24 * 60 * 60 * 1000;
const TRANSFER_RETENTION_MS = 29 * 24 * 60 * 60 * 1000;
const LEGACY_TRANSFER_RETENTION_MS = (28 * 24 + 12) * 60 * 60 * 1000;
const REGCHECK_USERNAME = defineSecret('REGCHECK_USERNAME');
const FEEDBACK_GMAIL_CLIENT_ID = defineSecret('FEEDBACK_GMAIL_CLIENT_ID_V2');
const FEEDBACK_GMAIL_CLIENT_SECRET = defineSecret('FEEDBACK_GMAIL_CLIENT_SECRET_V2');
const FEEDBACK_GMAIL_REFRESH_TOKEN = defineSecret('FEEDBACK_GMAIL_REFRESH_TOKEN');
const CODE_PATTERN = /^[A-F0-9]{32}$/;
const PUBLIC_EVENT_LIMIT = 500;
const PUBLIC_CATEGORIES = new Set([
  'Service', 'Reparation', 'Problem', 'Underhåll', 'Besiktning', 'Däck', 'Kostnad', 'Dokument', 'Annat',
]);

const FUNCTIONS_RUNTIME_SERVICE_ACCOUNT = 'fordonsmappen-functions@fordonsmappen-af27a.iam.gserviceaccount.com';
const TRANSFER_CLEANUP_SERVICE_ACCOUNT = 'fordonsmappen-transfer-cleanup@fordonsmappen-af27a.iam.gserviceaccount.com';

setGlobalOptions({
  region: 'europe-north1',
  maxInstances: 3,
  serviceAccount: FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
});

function requireUid(request, { allowUnverified = false } = {}) {
  if (!request.auth?.uid) throw new HttpsError('unauthenticated', 'Logga in för att överföra fordon.');
  if (!allowUnverified && request.auth.token.email_verified !== true) {
    throw new HttpsError('failed-precondition', 'Verifiera din e-postadress via mejlet innan du använder Fordonsmappen.');
  }
  return request.auth.uid;
}

function requireVehicleId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new HttpsError('invalid-argument', 'Fordonets ID är ogiltigt.');
  }
  return value;
}

function normalizeCode(value) {
  const code = typeof value === 'string' ? value.replace(/[\s-]/g, '').toUpperCase() : '';
  if (!CODE_PATTERN.test(code)) throw new HttpsError('invalid-argument', 'Överföringskoden har fel format.');
  return code;
}

function decodeXmlText(value) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([\da-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, '&');
}

function firstVehicleText(...values) {
  return values.find(value => typeof value === 'string' && value.trim())?.trim() || '';
}

function formatEngineSize(value) {
  const raw = firstVehicleText(typeof value === 'number' ? String(value) : value);
  const match = raw.match(/\d+(?:[.,]\d+)?/);
  if (!match) return raw;
  const displacement = Number(match[0].replace(',', '.'));
  if (!Number.isFinite(displacement) || displacement < 100) return raw;
  return `${(displacement / 1000).toLocaleString('sv-SE', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} l`;
}

function codeHash(code) {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}

function publicText(value, maxLength, label, required = false) {
  if (typeof value !== 'string') {
    if (required) throw new HttpsError('invalid-argument', `${label} saknas.`);
    return '';
  }
  const result = value.trim().slice(0, maxLength);
  if (required && !result) throw new HttpsError('invalid-argument', `${label} saknas.`);
  return result;
}

function publicNumber(value, label, required = false) {
  if (value == null && !required) return null;
  const result = Number(value);
  if (!Number.isFinite(result) || result < 0) {
    throw new HttpsError('invalid-argument', `${label} är ogiltigt.`);
  }
  return result;
}

function publicEventIdentity(event) {
  const mileage = event?.mileage == null ? null : Number(event.mileage);
  return JSON.stringify([
    typeof event?.category === 'string' ? event.category.trim() : '',
    typeof event?.date === 'string' ? event.date.trim().slice(0, 10) : '',
    Number.isFinite(mileage) && mileage >= 0 ? mileage : null,
    ['owner_entry', 'receipt', 'document', 'workshop', 'imported'].includes(event?.sourceType)
      ? event.sourceType
      : 'owner_entry',
  ]);
}

function sanitizePublicSnapshot(input) {
  if (!input || typeof input !== 'object' || !input.vehicle || typeof input.vehicle !== 'object'
    || !Array.isArray(input.events) || input.events.length > PUBLIC_EVENT_LIMIT) {
    throw new HttpsError('invalid-argument', 'Delningsprofilen har ett ogiltigt format.');
  }
  const vehicle = {
    name: publicText(input.vehicle.name, 80, 'Fordonsnamn', true),
    type: publicText(input.vehicle.type, 40, 'Fordonstyp'),
    make: publicText(input.vehicle.make, 60, 'Märke'),
    model: publicText(input.vehicle.model, 60, 'Modell'),
    year: publicText(input.vehicle.year, 4, 'Årsmodell'),
    mileage: publicNumber(input.vehicle.mileage, 'Miltal', true),
  };
  const events = input.events.map(event => {
    if (!event || typeof event !== 'object' || !PUBLIC_CATEGORIES.has(event.category)) {
      throw new HttpsError('invalid-argument', 'En historikpost har ogiltig kategori.');
    }
    const date = publicText(event.date, 10, 'Datum', true);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new HttpsError('invalid-argument', 'En historikpost har ogiltigt datum.');
    }
    return {
      category: event.category,
      title: publicText(event.title, 160, 'Händelserubrik', true),
      date,
      mileage: publicNumber(event.mileage, 'Händelsens miltal'),
      sourceType: ['owner_entry', 'receipt', 'document', 'workshop', 'imported'].includes(event.sourceType)
        ? event.sourceType
        : 'owner_entry',
    };
  });
  return { schemaVersion: 2, vehicle, events, updatedAt: Timestamp.now() };
}

function activeOwner(memberSnapshot, uid) {
  return memberSnapshot.exists
    && memberSnapshot.data().uid === uid
    && memberSnapshot.data().active === true
    && memberSnapshot.data().role === 'owner';
}

function exportValue(value) {
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (Buffer.isBuffer(value)) return { encoding: 'base64', data: value.toString('base64') };
  if (Array.isArray(value)) return value.map(exportValue);
  if (value && typeof value === 'object') {
    if (typeof value.path === 'string' && typeof value.get === 'function') return { documentPath: value.path };
    if (typeof value.latitude === 'number' && typeof value.longitude === 'number') {
      return { latitude: value.latitude, longitude: value.longitude };
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, exportValue(item)]));
  }
  return value;
}

async function collectUserDocuments(uid) {
  const documents = [];
  const seen = new Set();
  const add = (snapshot, include = true) => {
    if (!snapshot.exists || seen.has(snapshot.ref.path)) return;
    seen.add(snapshot.ref.path);
    if (include) documents.push({ path: snapshot.ref.path, data: exportValue(snapshot.data()) });
  };
  const userRoot = db.doc(`users/${uid}`);
  const walk = async ref => {
    const snapshot = await ref.get();
    add(snapshot);
    const collections = await ref.listCollections();
    for (const collection of collections) {
      const page = await collection.get();
      for (const child of page.docs) await walk(child.ref);
    }
  };
  await walk(userRoot);

  const membershipSnapshot = await db.collection(`users/${uid}/vehicleMemberships`).get();
  for (const membership of membershipSnapshot.docs) {
    const vehicleId = membership.data().vehicleId || membership.id;
    const vehicleRef = db.doc(`vehicles/${vehicleId}`);
    const [vehicleSnapshot, memberSnapshot] = await Promise.all([
      vehicleRef.get(), db.doc(`vehicles/${vehicleId}/members/${uid}`).get(),
    ]);
    add(vehicleSnapshot);
    add(memberSnapshot);
    const isActive = memberSnapshot.exists && memberSnapshot.data().active === true;
    for (const [collectionName, ownerField] of [['events', 'createdByUid'], ['problems', 'createdByUid']]) {
      const collection = vehicleRef.collection(collectionName);
      const records = isActive
        ? await collection.get()
        : await collection.where(ownerField, '==', uid).get();
      records.docs.forEach(snapshot => add(snapshot));
    }
    const ownership = await vehicleRef.collection('ownershipHistory').where('ownerUid', '==', uid).get();
    ownership.docs.forEach(snapshot => add(snapshot));
  }

  const [createdTransfers, acceptedTransfers] = await Promise.all([
    db.collection('transferRequests').where('fromUid', '==', uid).get(),
    db.collection('transferRequests').where('acceptedByUid', '==', uid).get(),
  ]);
  [...createdTransfers.docs, ...acceptedTransfers.docs].forEach(snapshot => add(snapshot));

  const mappings = await db.collection(`users/${uid}/publicShareMappings`).get();
  for (const mapping of mappings.docs) {
    const token = mapping.data().token;
    if (typeof token !== 'string') continue;
    add(await db.doc(`publicVehicles/${token}`).get());
  }
  return documents;
}

export const exportAccountData = onRequest({
  region: 'europe-north1',
  cors: true,
  timeoutSeconds: 540,
  memory: '1GiB',
}, async (request, response) => {
  response.set('Cache-Control', 'no-store, no-cache, private, max-age=0');
  response.set('Pragma', 'no-cache');
  response.set('Expires', '0');
  if (request.method !== 'GET') {
    response.set('Allow', 'GET').status(405).send('Method not allowed.');
    return;
  }
  const authorization = request.get('Authorization') || '';
  const match = authorization.match(/^Bearer (.+)$/);
  if (!match) {
    response.status(401).send('Logga in för att exportera kontodata.');
    return;
  }

  let uid;
  try {
    uid = (await adminAuth.verifyIdToken(match[1])).uid;
  } catch {
    response.status(401).send('Inloggningen har gått ut. Logga in igen och försök på nytt.');
    return;
  }

  try {
    const user = await adminAuth.getUser(uid);
    const documents = await collectUserDocuments(uid);
    const [[eventFiles], [profileFiles]] = await Promise.all([
      bucket.getFiles({ prefix: `users/${uid}/events/` }),
      bucket.getFiles({ prefix: `users/${uid}/profile/` }),
    ]);
    const files = [...eventFiles, ...profileFiles];
    const exportedAt = new Date().toISOString();
    response.set('X-Exported-At', exportedAt);
    response.set('Content-Type', 'application/gzip');
    response.set('Content-Disposition', 'attachment; filename="fordonsmappen-kontoexport.json.gz"');
    const gzip = createGzip();
    gzip.pipe(response);
    const write = chunk => new Promise((resolve, reject) => {
      gzip.write(chunk, error => error ? reject(error) : resolve());
    });
    await write(JSON.stringify({
      schemaVersion: 1,
      exportedAt,
      account: {
        uid,
        email: user.email || null,
        displayName: user.displayName || null,
        photoURL: user.photoURL || null,
        createdAt: user.metadata.creationTime || null,
      },
      documents,
    }).slice(0, -1) + ',"files":[');
    let first = true;
    for (const file of files) {
      if (!first) await write(',');
      first = false;
      const [contents] = await file.download();
      await write(JSON.stringify({
        path: file.name,
        name: file.name.split('/').at(-1),
        contentType: file.metadata.contentType || 'application/octet-stream',
        contentBase64: contents.toString('base64'),
      }));
    }
    await write(']}');
    gzip.end();
    await finished(gzip);
    console.info('Account export completed', {
      exportedAt,
      documentCount: documents.length,
      fileCount: files.length,
    });
  } catch (error) {
    console.error('Kunde inte skapa kontoexport', { uid, message: error?.message });
    if (!response.headersSent) response.status(500).send('Kunde inte skapa exporten. Försök igen senare.');
    else response.end();
  }
});

export const syncGoogleProfilePhoto = onCall(async request => {
  const uid = requireUid(request);
  const user = await adminAuth.getUser(uid);
  const googlePhotoURL = user.providerData.find(provider => provider.providerId === 'google.com')?.photoURL
    || user.photoURL;
  if (!googlePhotoURL) {
    console.info('Profile photo sync result', { result: 'skipped', reason: 'missing-photo-url' });
    return { photoURL: null, result: 'skipped' };
  }

  let photoUrl;
  try {
    photoUrl = new URL(googlePhotoURL);
  } catch {
    console.warn('Profile photo sync result', { result: 'skipped', reason: 'invalid-photo-url' });
    throw new HttpsError('failed-precondition', 'Google-profilbildens adress är ogiltig.');
  }
  const host = photoUrl.hostname.toLowerCase();
  if (photoUrl.protocol !== 'https:'
    || !(host === 'googleusercontent.com' || host.endsWith('.googleusercontent.com'))) {
    console.info('Profile photo sync result', { result: 'skipped', reason: 'unsupported-photo-host' });
    return { photoURL: user.photoURL || null, result: 'skipped' };
  }

  const path = `users/${uid}/profile/avatar`;
  const profileFile = bucket.file(path);
  const [exists] = await profileFile.exists();
  if (exists) {
    const [metadata] = await profileFile.getMetadata();
    const token = metadata.metadata?.firebaseStorageDownloadTokens;
    if (token) {
      console.info('Profile photo sync result', { result: 'already-stored' });
      return { photoURL: `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(path)}?alt=media&token=${encodeURIComponent(token)}`, result: 'already-stored' };
    }
  }

  let image;
  try {
    const signal = AbortSignal.timeout(15000);
    let imageResponse;
    for (let redirects = 0; redirects <= 3; redirects += 1) {
      imageResponse = await fetch(photoUrl, { redirect: 'manual', signal });
      if (![301, 302, 303, 307, 308].includes(imageResponse.status)) break;
      const location = imageResponse.headers.get('location');
      if (!location || redirects === 3) throw new Error('Too many image redirects');
      const nextUrl = new URL(location, photoUrl);
      const nextHost = nextUrl.hostname.toLowerCase();
      if (nextUrl.protocol !== 'https:'
        || !(nextHost === 'googleusercontent.com' || nextHost.endsWith('.googleusercontent.com'))) {
        throw new Error('Image redirect host is not allowed');
      }
      photoUrl = nextUrl;
    }
    const result = imageResponse;
    if (!result.ok) throw new Error(`HTTP ${result.status}`);
    const contentType = (result.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) {
      throw new Error('Unsupported image type');
    }
    const contentLength = Number(result.headers.get('content-length') || 0);
    if (contentLength >= 5 * 1024 * 1024) throw new Error('Image exceeds size limit');
    const reader = result.body?.getReader();
    if (!reader) throw new Error('Image response has no body');
    const chunks = [];
    let byteLength = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength >= 5 * 1024 * 1024) {
        await reader.cancel();
        throw new Error('Image exceeds size limit');
      }
      chunks.push(Buffer.from(value));
    }
    image = Buffer.concat(chunks, byteLength);
    if (!image.length) throw new Error('Image is empty');

    const token = randomBytes(16).toString('hex');
    await profileFile.save(image, {
      resumable: false,
      metadata: {
        contentType,
        metadata: { firebaseStorageDownloadTokens: token, source: 'google-profile-photo' },
      },
    });
    const photoURL = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
    console.info('Profile photo sync result', { result: 'stored', contentType, byteLength: image.length });
    return { photoURL, result: 'stored' };
  } catch (error) {
    console.error('Google-profilbildet kunde inte sparas i Storage', { message: error?.message });
    throw new HttpsError('unavailable', 'Profilbilden kunde inte kopieras till kontots fillagring.');
  }
});

export const lookupVehicleRegistration = onCall({
  secrets: [REGCHECK_USERNAME],
  timeoutSeconds: 30,
}, async request => {
  requireUid(request);
  const registrationNumber = typeof request.data?.registrationNumber === 'string'
    ? request.data.registrationNumber.replace(/[\s-]/g, '').toUpperCase()
    : '';
  if (!/^[A-Z]{3}\d{2}[A-Z0-9]$/.test(registrationNumber)) {
    throw new HttpsError('invalid-argument', 'Ange ett svenskt registreringsnummer, till exempel ABC123.');
  }
  const apiUsername = REGCHECK_USERNAME.value().trim();
  if (!apiUsername) {
    throw new HttpsError('failed-precondition', 'Fordonsuppslag är inte konfigurerat ännu.');
  }

  let response;
  try {
    response = await fetch('https://www.regcheck.org.uk/api/reg.asmx/CheckSweden', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ RegistrationNumber: registrationNumber, username: apiUsername }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    console.warn('Vehicle lookup request failed', { name: error?.name || 'unknown' });
    throw new HttpsError('unavailable', 'Fordonsuppslaget kunde inte nå tjänsten. Försök igen senare.');
  }
  if (!response.ok) {
    console.warn('Vehicle lookup returned an HTTP error', { status: response.status });
    throw new HttpsError('unavailable', 'Fordonsuppslaget är tillfälligt otillgängligt.');
  }

  const xml = await response.text();
  const encodedVehicleJson = xml.match(/<vehicleJson(?:\s[^>]*)?>([\s\S]*?)<\/vehicleJson>/i)?.[1];
  if (!encodedVehicleJson) {
    throw new HttpsError('not-found', 'Inga fordonsuppgifter hittades för registreringsnumret.');
  }

  let vehicleData;
  try {
    vehicleData = JSON.parse(decodeXmlText(encodedVehicleJson.trim()));
  } catch {
    console.warn('Vehicle lookup returned an unreadable response');
    throw new HttpsError('unavailable', 'Fordonsuppgifterna kunde inte läsas. Försök igen senare.');
  }

  const make = firstVehicleText(vehicleData.CarMake?.CurrentTextValue, vehicleData.MakeDescription);
  const model = firstVehicleText(vehicleData.CarModel?.CurrentTextValue, vehicleData.ModelDescription);
  const engineSize = formatEngineSize(vehicleData.EngineSize?.CurrentTextValue);
  const rawYear = firstVehicleText(vehicleData.ManufactureYearFrom, vehicleData.RegistrationYear);
  const year = /^\d{4}$/.test(rawYear) && Number(rawYear) >= 1886 && Number(rawYear) <= new Date().getFullYear() + 1
    ? rawYear
    : '';
  if (!make && !model && !year && !engineSize) {
    throw new HttpsError('not-found', 'Inga fordonsuppgifter hittades för registreringsnumret.');
  }

  return { make, model, year, engineSize };
});

export const deleteAccountData = onCall(async request => {
  const uid = requireUid(request, { allowUnverified: true });
  const authTime = Number(request.auth.token.auth_time || 0) * 1000;
  if (!authTime || Date.now() - authTime > 5 * 60 * 1000) {
    throw new HttpsError('failed-precondition', 'Logga in igen innan kontot raderas.');
  }

  await adminAuth.revokeRefreshTokens(uid);
  const membershipSnapshot = await db.collection(`users/${uid}/vehicleMemberships`).get();
  const memberSnapshots = await db.collectionGroup('members').where('uid', '==', uid).get();
  const vehicleIds = new Set([
    ...membershipSnapshot.docs.map(doc => doc.data().vehicleId || doc.id),
    ...memberSnapshots.docs.map(doc => doc.ref.parent.parent?.id).filter(Boolean),
  ]);

  const mappings = await db.collection(`users/${uid}/publicShareMappings`).get();
  await Promise.all(mappings.docs.map(mapping => {
    const token = mapping.data().token;
    return typeof token === 'string' ? db.doc(`publicVehicles/${token}`).delete() : Promise.resolve();
  }));

  const removedVehicleCount = [];
  const vehicleIdList = [...vehicleIds];
  // Process a few vehicles at a time to avoid making total deletion time grow
  // linearly while keeping Firestore/storage pressure bounded.
  for (let offset = 0; offset < vehicleIdList.length; offset += 4) {
    await Promise.all(vehicleIdList.slice(offset, offset + 4).map(async vehicleId => {
      const vehicleRef = db.doc(`vehicles/${vehicleId}`);
      const [vehicleSnapshot, members] = await Promise.all([
        vehicleRef.get(), vehicleRef.collection('members').get(),
      ]);
      const survivingMembers = members.docs.filter(doc => doc.id !== uid && doc.data().active === true);
      if (!survivingMembers.length) {
        await Promise.all(members.docs.map(member =>
          db.doc(`users/${member.id}/vehicleMemberships/${vehicleId}`).delete().catch(() => {}),
        ));
        await db.recursiveDelete(vehicleRef);
        removedVehicleCount.push(vehicleId);
        return;
      }

      const [events, problems, ownership, corrections, shareMappings] = await Promise.all([
        vehicleRef.collection('events').where('createdByUid', '==', uid).get(),
        vehicleRef.collection('problems').where('createdByUid', '==', uid).get(),
        vehicleRef.collection('ownershipHistory').where('ownerUid', '==', uid).get(),
        vehicleRef.collection('eventCorrections').where('createdByUid', '==', uid).get(),
        db.collectionGroup('publicShareMappings').where('vehicleId', '==', vehicleId).get(),
      ]);
      const removedEventKeys = new Set(events.docs.map(doc => publicEventIdentity(doc.data())));
      const updates = [
      ...events.docs.map(doc => ({
        ref: doc.ref,
        data: {
          createdByUid: FieldValue.delete(),
          // Titles are free text; retain only the controlled category as a neutral label.
          title: doc.data().category,
        },
      })),
      ...problems.docs.map(doc => ({
        ref: doc.ref,
        data: { createdByUid: FieldValue.delete(), title: 'Tidigare notering' },
      })),
      ...ownership.docs.map(doc => ({ ref: doc.ref, delete: true })),
      ...corrections.docs.map(doc => ({ ref: doc.ref, delete: true })),
      { ref: vehicleRef.collection('members').doc(uid), delete: true },
      { ref: db.doc(`users/${uid}/vehicleMemberships/${vehicleId}`), delete: true },
      ];
      const publicShareUpdates = await Promise.all(shareMappings.docs.map(async mapping => {
        const token = mapping.data().token;
        if (typeof token !== 'string') return null;
        const publicRef = db.doc(`publicVehicles/${token}`);
        const publicSnapshot = await publicRef.get();
        const publicEvents = publicSnapshot.data()?.events;
        if (!Array.isArray(publicEvents)) return null;
        let changed = false;
        const sanitizedEvents = publicEvents.map(event => {
          if (!removedEventKeys.has(publicEventIdentity(event))) return event;
          changed = true;
          return { ...event, title: event.category };
        });
        if (changed) return {
          ref: publicRef,
          data: { events: sanitizedEvents, updatedAt: Timestamp.now() },
        };
        return null;
      }));
      updates.push(...publicShareUpdates.filter(Boolean));
      if (vehicleSnapshot.exists && vehicleSnapshot.data().createdByUid === uid) {
        updates.push({ ref: vehicleRef, data: { createdByUid: FieldValue.delete() } });
      }
      for (let offset = 0; offset < updates.length; offset += 400) {
        const batch = db.batch();
        for (const update of updates.slice(offset, offset + 400)) {
          if (update.delete) batch.delete(update.ref);
          else batch.update(update.ref, update.data);
        }
        await batch.commit();
      }
    }));
  }

  const [createdTransfers, acceptedTransfers] = await Promise.all([
    db.collection('transferRequests').where('fromUid', '==', uid).get(),
    db.collection('transferRequests').where('acceptedByUid', '==', uid).get(),
  ]);
  const transferRefs = new Map([...createdTransfers.docs, ...acceptedTransfers.docs]
    .map(doc => [doc.ref.path, doc.ref]));
  await Promise.all([...transferRefs.values()].map(ref => ref.delete()));

  await bucket.deleteFiles({ prefix: `users/${uid}/` });
  await db.recursiveDelete(db.doc(`users/${uid}`));
  await adminAuth.deleteUser(uid);
  return { deleted: true, removedVehicleCount: removedVehicleCount.length };
});

export const publishPublicVehicle = onCall(async request => {
  const uid = requireUid(request);
  const vehicleId = requireVehicleId(request.data?.vehicleId);
  const snapshot = sanitizePublicSnapshot(request.data?.snapshot);
  const vehicleRef = db.doc(`vehicles/${vehicleId}`);
  const memberRef = db.doc(`vehicles/${vehicleId}/members/${uid}`);
  const mappingRef = db.doc(`users/${uid}/publicShareMappings/${vehicleId}`);
  const legacyShareRef = db.doc(`publicVehicles/${vehicleId}`);

  const [currentVehicle, currentMember] = await Promise.all([vehicleRef.get(), memberRef.get()]);
  if (!currentVehicle.exists || !activeOwner(currentMember, uid)) {
    throw new HttpsError('permission-denied', 'Bara en aktiv fordonsägare kan publicera profilen.');
  }
  // The client can have a pending local snapshot from before account deletion. Keep
  // those history rows visible, but never let a stale free-text title overwrite the
  // neutral category title written by deleteAccountData.
  const storedEvents = await vehicleRef.collection('events').get();
  const anonymizedEventIdentities = new Set(storedEvents.docs
    .filter(doc => typeof doc.data().createdByUid !== 'string' || !doc.data().createdByUid)
    .map(doc => publicEventIdentity(doc.data())));
  const safeSnapshot = {
    ...snapshot,
    events: snapshot.events.map(event => anonymizedEventIdentities.has(publicEventIdentity(event))
      ? { ...event, title: event.category }
      : event),
  };

  const token = await db.runTransaction(async transaction => {
    const [vehicleSnapshot, memberSnapshot, mappingSnapshot] = await Promise.all([
      transaction.get(vehicleRef), transaction.get(memberRef), transaction.get(mappingRef),
    ]);
    if (!vehicleSnapshot.exists || !activeOwner(memberSnapshot, uid)) {
      throw new HttpsError('permission-denied', 'Bara en aktiv fordonsägare kan publicera profilen.');
    }
    const shareToken = mappingSnapshot.exists && typeof mappingSnapshot.data().token === 'string'
      ? mappingSnapshot.data().token
      : randomBytes(24).toString('base64url');
    const publicShareRef = db.doc(`publicVehicles/${shareToken}`);
    const [publicShareSnapshot, legacyShareSnapshot] = await Promise.all([
      transaction.get(publicShareRef),
      transaction.get(legacyShareRef),
    ]);
    transaction.set(mappingRef, { schemaVersion: 1, token: shareToken, vehicleId, ownerUid: uid });
    transaction.set(publicShareRef, safeSnapshot);
    if (vehicleId !== shareToken && legacyShareSnapshot.exists) transaction.delete(legacyShareRef);
    // If a stale/corrupt mapping points elsewhere, remove its old public snapshot too.
    const priorToken = mappingSnapshot.data()?.token;
    if (mappingSnapshot.exists && priorToken !== shareToken && typeof priorToken === 'string') {
      transaction.delete(db.doc(`publicVehicles/${priorToken}`));
    }
    return shareToken;
  });
  return { shareToken: token };
});

export const revokePublicVehicleShare = onCall(async request => {
  const uid = requireUid(request);
  const vehicleId = requireVehicleId(request.data?.vehicleId);
  const vehicleRef = db.doc(`vehicles/${vehicleId}`);
  const memberRef = db.doc(`vehicles/${vehicleId}/members/${uid}`);
  const mappingRef = db.doc(`users/${uid}/publicShareMappings/${vehicleId}`);
  const legacyShareRef = db.doc(`publicVehicles/${vehicleId}`);

  await db.runTransaction(async transaction => {
    const [vehicleSnapshot, memberSnapshot, mappingSnapshot] = await Promise.all([
      transaction.get(vehicleRef), transaction.get(memberRef), transaction.get(mappingRef),
    ]);
    if (!vehicleSnapshot.exists || !activeOwner(memberSnapshot, uid)) {
      throw new HttpsError('permission-denied', 'Bara en aktiv fordonsägare kan återkalla profilen.');
    }
    const shareRef = mappingSnapshot.exists && typeof mappingSnapshot.data().token === 'string'
      ? db.doc(`publicVehicles/${mappingSnapshot.data().token}`)
      : null;
    const shareSnapshot = shareRef ? await transaction.get(shareRef) : null;
    const legacySnapshot = vehicleId === mappingSnapshot.data()?.token
      ? null
      : await transaction.get(legacyShareRef);
    if (shareRef && shareSnapshot?.exists) transaction.delete(shareRef);
    if (legacySnapshot?.exists) transaction.delete(legacyShareRef);
    if (mappingSnapshot.exists) transaction.delete(mappingRef);
  });
  return { revoked: true };
});

export const createVehicleTransfer = onCall(async request => {
  const sellerUid = requireUid(request);
  const vehicleId = requireVehicleId(request.data?.vehicleId);
  const vehicleRef = db.doc(`vehicles/${vehicleId}`);
  const memberRef = db.doc(`vehicles/${vehicleId}/members/${sellerUid}`);
  const [vehicle, member] = await Promise.all([vehicleRef.get(), memberRef.get()]);

  if (!vehicle.exists || !member.exists
    || member.data().uid !== sellerUid
    || member.data().active !== true
    || member.data().role !== 'owner') {
    throw new HttpsError('permission-denied', 'Du är inte aktiv ägare av det här fordonet.');
  }

  const code = randomBytes(16).toString('hex').toUpperCase();
  const transferId = codeHash(code);
  const expiresAtMs = Date.now() + TRANSFER_LIFETIME_MS;
  await db.doc(`transferRequests/${transferId}`).create({
    schemaVersion: 1,
    vehicleId,
    fromUid: sellerUid,
    status: 'pending',
    createdAt: FieldValue.serverTimestamp(),
    expiresAt: Timestamp.fromMillis(expiresAtMs),
    deleteAfter: Timestamp.fromMillis(expiresAtMs + TRANSFER_RETENTION_MS),
  });

  // The raw code is returned once. Firestore stores only its SHA-256 digest as the document ID.
  return { code, transferId, expiresAt: expiresAtMs };
});

export const acceptVehicleTransfer = onCall(async request => {
  const buyerUid = requireUid(request);
  const code = normalizeCode(request.data?.code);
  const transferId = codeHash(code);
  const requestRef = db.doc(`transferRequests/${transferId}`);

  const result = await db.runTransaction(async transaction => {
    const transferSnapshot = await transaction.get(requestRef);
    if (!transferSnapshot.exists) throw new HttpsError('not-found', 'Koden är ogiltig eller har gått ut.');
    const transfer = transferSnapshot.data();
    if (transfer.status === 'accepted' && transfer.acceptedByUid === buyerUid) {
      return { vehicleId: transfer.vehicleId, alreadyAccepted: true };
    }
    if (transfer.status !== 'pending') {
      throw new HttpsError('failed-precondition', 'Koden har redan använts eller återkallats.');
    }
    if (!(transfer.expiresAt instanceof Timestamp) || transfer.expiresAt.toMillis() <= Date.now()) {
      transaction.update(requestRef, { status: 'expired', expiredAt: FieldValue.serverTimestamp() });
      return { expired: true };
    }

    const vehicleId = requireVehicleId(transfer.vehicleId);
    const sellerUid = transfer.fromUid;
    if (typeof sellerUid !== 'string' || sellerUid === buyerUid) {
      throw new HttpsError('failed-precondition', 'Överföringskoden kan inte användas av detta konto.');
    }

    const vehicleRef = db.doc(`vehicles/${vehicleId}`);
    const sellerMemberRef = db.doc(`vehicles/${vehicleId}/members/${sellerUid}`);
    const buyerMemberRef = db.doc(`vehicles/${vehicleId}/members/${buyerUid}`);
    const sellerIndexRef = db.doc(`users/${sellerUid}/vehicleMemberships/${vehicleId}`);
    const buyerIndexRef = db.doc(`users/${buyerUid}/vehicleMemberships/${vehicleId}`);
    const buyerMigrationMarkerRef = db.doc(`users/${buyerUid}/migrationStatus/vehicleModelV2`);
    const buyerLegacyStateRef = db.doc(`users/${buyerUid}/appData/primary`);
    const publicVehicleRef = db.doc(`publicVehicles/${vehicleId}`);
    const sellerShareMappingRef = db.doc(`users/${sellerUid}/publicShareMappings/${vehicleId}`);
    const activeHistoryQuery = db.collection(`vehicles/${vehicleId}/ownershipHistory`)
      .where('ownerUid', '==', sellerUid);

    const [vehicleSnapshot, sellerMemberSnapshot, buyerMemberSnapshot, sellerIndexSnapshot,
      activeHistorySnapshot, buyerMigrationMarkerSnapshot, buyerLegacyStateSnapshot,
      sellerShareMappingSnapshot] = await Promise.all([
      transaction.get(vehicleRef),
      transaction.get(sellerMemberRef),
      transaction.get(buyerMemberRef),
      transaction.get(sellerIndexRef),
      transaction.get(activeHistoryQuery),
      transaction.get(buyerMigrationMarkerRef),
      transaction.get(buyerLegacyStateRef),
      transaction.get(sellerShareMappingRef),
    ]);

    const sellerPublicShareRef = sellerShareMappingSnapshot.exists
      && typeof sellerShareMappingSnapshot.data().token === 'string'
      ? db.doc(`publicVehicles/${sellerShareMappingSnapshot.data().token}`)
      : null;
    if (sellerPublicShareRef) await transaction.get(sellerPublicShareRef);

    if (!vehicleSnapshot.exists
      || !sellerMemberSnapshot.exists
      || sellerMemberSnapshot.data().uid !== sellerUid
      || sellerMemberSnapshot.data().active !== true
      || sellerMemberSnapshot.data().role !== 'owner'
      || !sellerIndexSnapshot.exists
      || sellerIndexSnapshot.data().active !== true) {
      throw new HttpsError('failed-precondition', 'Säljaren är inte längre aktiv ägare av fordonet.');
    }
    if (buyerMemberSnapshot.exists && buyerMemberSnapshot.data().active === true) {
      throw new HttpsError('already-exists', 'Ditt konto har redan åtkomst till fordonet.');
    }

    const activeHistory = activeHistorySnapshot.docs.filter(doc => doc.data().endedAt == null);
    if (activeHistory.length === 0) {
      throw new HttpsError('failed-precondition', 'Fordonets aktiva ägarhistorik saknas; överföringen stoppades.');
    }

    const now = Timestamp.now();
    const ownershipHistoryId = `transfer-${transferId}`;
    const newHistoryRef = db.doc(`vehicles/${vehicleId}/ownershipHistory/${ownershipHistoryId}`);
    transaction.update(sellerMemberRef, { active: false, role: 'former_owner' });
    transaction.update(sellerIndexRef, { active: false, role: 'former_owner' });
    transaction.set(buyerMemberRef, {
      schemaVersion: 2,
      uid: buyerUid,
      role: 'owner',
      active: true,
      startedAt: now,
      ownershipHistoryId,
    });
    transaction.set(buyerIndexRef, {
      schemaVersion: 2,
      vehicleId,
      role: 'owner',
      active: true,
    });
    activeHistory.forEach(doc => transaction.update(doc.ref, { endedAt: now }));
    transaction.create(newHistoryRef, {
      schemaVersion: 2,
      ownerUid: buyerUid,
      startedAt: now,
      endedAt: null,
      source: 'app-transfer',
    });
    transaction.update(requestRef, {
      status: 'accepted',
      acceptedByUid: buyerUid,
      acceptedAt: now,
      deleteAfter: Timestamp.fromMillis(now.toMillis() + TRANSFER_RETENTION_MS),
    });
    // A completely new buyer may have no legacy blob to trigger its normal migration.
    // Mark its transferred v2 membership ready, but leave legacy accounts to migrate first.
    if ((!buyerMigrationMarkerSnapshot.exists || buyerMigrationMarkerSnapshot.data().complete !== true)
      && !buyerLegacyStateSnapshot.exists) {
      transaction.set(buyerMigrationMarkerRef, {
        schemaVersion: 2,
        sourceSchemaVersion: 0,
        complete: true,
        counts: { transferredVehicles: 1 },
        vehicleCount: 1,
        completedAt: now,
      });
    }
    // A seller's public snapshot must not stay live or be republished by the former owner.
    transaction.delete(publicVehicleRef);
    if (sellerPublicShareRef) transaction.delete(sellerPublicShareRef);
    if (sellerShareMappingSnapshot.exists) transaction.delete(sellerShareMappingRef);

    return { vehicleId, alreadyAccepted: false };
  });

  if (result.expired) throw new HttpsError('deadline-exceeded', 'Överföringskoden har gått ut.');
  return result;
});

export const purgeExpiredVehicleTransfers = onSchedule({
  schedule: 'every 6 hours',
  timeZone: 'UTC',
  timeoutSeconds: 540,
  region: 'europe-west1',
  serviceAccount: TRANSFER_CLEANUP_SERVICE_ACCOUNT,
}, async () => {
  const now = Timestamp.now();
  const dueQuery = db.collection('transferRequests')
    .where('deleteAfter', '<=', now)
    .orderBy('deleteAfter');
  const legacyCutoff = Timestamp.fromMillis(now.toMillis() - LEGACY_TRANSFER_RETENTION_MS);
  const legacyQuery = db.collection('transferRequests')
    .where('expiresAt', '<=', legacyCutoff)
    .orderBy('expiresAt');

  async function purge(query, legacyOnly = false) {
    let cursor = null;
    let deleted = 0;
    while (true) {
      let pageQuery = query.limit(400);
      if (cursor) pageQuery = pageQuery.startAfter(cursor);
      const page = await pageQuery.get();
      if (page.empty) break;

      const writer = db.bulkWriter();
      for (const transfer of page.docs) {
        if (!legacyOnly || !(transfer.data().deleteAfter instanceof Timestamp)) {
          writer.delete(transfer.ref);
          deleted += 1;
        }
      }
      await writer.close();
      cursor = page.docs[page.docs.length - 1];
      if (page.docs.length < 400) break;
    }
    return deleted;
  }

  const [newTransfers, legacyTransfers] = await Promise.all([
    purge(dueQuery),
    purge(legacyQuery, true),
  ]);
  console.info('Purged expired vehicle transfer documents', {
    newTransfers,
    legacyTransfers,
  });
});

export const registerPushToken = onCall(async request => {
  const uid = requireUid(request);
  const token = request.data?.token;
  if (typeof token !== 'string' || token.length < 40 || token.length > 4096 || /\s/.test(token)) {
    throw new HttpsError('invalid-argument', 'Webbläsarens notisregistrering är ogiltig.');
  }
  const tokenId = createHash('sha256').update(token).digest('hex');
  const ref = db.doc(`users/${uid}/pushTokens/${tokenId}`);
  const deviceLabel = typeof request.data?.deviceLabel === 'string'
    ? request.data.deviceLabel.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80)
    : '';
  const existing = await ref.get();
  if (!existing.exists) {
    const current = await ref.parent.limit(10).get();
    if (current.size >= 10) {
      throw new HttpsError('resource-exhausted', 'Ta bort en gammal enhet innan du lägger till fler.');
    }
  }
  await ref.set({ token, deviceLabel: deviceLabel || 'Enhet', updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return { registered: true };
});

export const unregisterPushToken = onCall(async request => {
  const uid = requireUid(request);
  const token = request.data?.token;
  if (typeof token !== 'string' || token.length < 40 || token.length > 4096 || /\s/.test(token)) {
    throw new HttpsError('invalid-argument', 'Webbläsarens notisregistrering är ogiltig.');
  }
  const tokenId = createHash('sha256').update(token).digest('hex');
  await db.doc(`users/${uid}/pushTokens/${tokenId}`).delete();
  return { unregistered: true };
});

export const removePushDevice = onCall(async request => {
  const uid = requireUid(request);
  const deviceId = request.data?.deviceId;
  if (typeof deviceId !== 'string' || !/^[a-f0-9]{64}$/.test(deviceId)) {
    throw new HttpsError('invalid-argument', 'Enhetens ID är ogiltigt.');
  }
  await db.doc(`users/${uid}/pushTokens/${deviceId}`).delete();
  return { removed: true };
});

export const listPushDevices = onCall(async request => {
  const uid = requireUid(request);
  const snapshot = await db.collection(`users/${uid}/pushTokens`).get();
  return {
    devices: snapshot.docs.map(document => {
      const data = document.data();
      return {
        id: document.id,
        label: typeof data.deviceLabel === 'string' ? data.deviceLabel : 'Enhet',
        updatedAt: data.updatedAt?.toDate?.().toISOString() || null,
      };
    }),
  };
});

export const sendDueReminderNotifications = onSchedule({
  schedule: '0 7-9 * * *',
  timeZone: 'Europe/Stockholm',
  timeoutSeconds: 540,
  region: 'europe-west1',
  serviceAccount: FUNCTIONS_RUNTIME_SERVICE_ACCOUNT,
}, async () => {
  const dateParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Stockholm',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const datePart = type => dateParts.find(part => part.type === type)?.value;
  const today = `${datePart('year')}-${datePart('month')}-${datePart('day')}`;
  const dueReminders = await db.collectionGroup('reminders').where('due', '==', today).get();
  let sent = 0;
  let alreadySent = 0;
  let invalidReminderPath = 0;
  let inactiveVehicleMembership = 0;
  let noRegisteredTokens = 0;
  let attemptedTokens = 0;
  let deliveredTokens = 0;
  let failedTokens = 0;
  let expiredTokens = 0;
  const failureCodes = {};

  for (const reminder of dueReminders.docs) {
    const data = reminder.data();
    if (data.pushSentForDate === today) {
      alreadySent += 1;
      continue;
    }
    const path = reminder.ref.path.split('/');
    if (path.length !== 6 || path[0] !== 'users' || path[2] !== 'privateVehicles' || path[4] !== 'reminders') {
      invalidReminderPath += 1;
      continue;
    }
    const [, uid, , vehicleId] = path;
    const membership = await db.doc(`users/${uid}/vehicleMemberships/${vehicleId}`).get();
    if (!membership.exists || membership.data()?.active !== true) {
      inactiveVehicleMembership += 1;
      continue;
    }
    const tokenSnapshot = await db.collection(`users/${uid}/pushTokens`).get();
    if (tokenSnapshot.empty) {
      noRegisteredTokens += 1;
      continue;
    }

    let reminderSent = false;
    for (const tokenDocument of tokenSnapshot.docs) {
      const token = tokenDocument.data().token;
      if (typeof token !== 'string') continue;
      attemptedTokens += 1;
      try {
        await getMessaging().send({
          token,
          data: {
            title: 'Påminnelse från Fordonsmappen',
            body: `${String(data.title || 'Din fordonsmappspåminnelse').slice(0, 160)} är aktuell idag.`,
            url: `/?page=reminders&reminderId=${encodeURIComponent(reminder.id)}&vehicleId=${encodeURIComponent(vehicleId)}`,
            reminderId: reminder.id,
            vehicleId,
          },
        });
        reminderSent = true;
        deliveredTokens += 1;
      } catch (error) {
        if (['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'].includes(error?.code)) {
          await tokenDocument.ref.delete();
          expiredTokens += 1;
        } else {
          failedTokens += 1;
          const code = error?.code || 'unknown';
          failureCodes[code] = (failureCodes[code] || 0) + 1;
          console.error('Reminder push delivery failed', { code });
        }
      }
    }

    if (reminderSent) {
      await reminder.ref.set({
        pushSentForDate: today,
        pushSentAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      sent += 1;
    }
  }
  console.info('Due reminder push run completed', {
    date: today,
    due: dueReminders.size,
    sent,
    alreadySent,
    invalidReminderPath,
    inactiveVehicleMembership,
    noRegisteredTokens,
    attemptedTokens,
    deliveredTokens,
    failedTokens,
    expiredTokens,
    failureCodes,
  });
});

const FEEDBACK_INBOX_URL = 'https://www.fordonsmappen.se/?feedbackInbox=1';

function timestampAfterTwelveMonths(from) {
  const source = from instanceof Date ? from : new Date(from);
  const year = source.getUTCFullYear();
  const month = source.getUTCMonth() + 12;
  const day = source.getUTCDate();
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Timestamp.fromDate(new Date(Date.UTC(year, month, Math.min(day, lastDay), source.getUTCHours(), source.getUTCMinutes(), source.getUTCSeconds(), source.getUTCMilliseconds())));
}

function requireFeedbackOwner(request) {
  const uid = requireUid(request);
  if (!mayAccessFeedbackInbox(uid)) throw new HttpsError('permission-denied', 'Du har inte behörighet till feedbackinkorgen.');
  return uid;
}

function requireFeedbackId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new HttpsError('invalid-argument', 'Ärendets ID är ogiltigt.');
  }
  return value;
}

async function consumeFeedbackRateLimit(request) {
  const ip = String(request.rawRequest?.ip || '').trim();
  if (!ip) throw new HttpsError('failed-precondition', 'Förfrågan kunde inte verifieras.');
  const nowMs = Date.now();
  const hour = Math.floor(nowMs / (60 * 60 * 1000));
  const day = Math.floor(nowMs / (24 * 60 * 60 * 1000));
  const keyFor = window => createHash('sha256').update(`${process.env.GCLOUD_PROJECT || 'fordonsmappen'}:${ip}:${window}`).digest('hex');
  const hourRef = db.doc(`feedbackRateLimits/${keyFor(`hour:${hour}`)}`);
  const dayRef = db.doc(`feedbackRateLimits/${keyFor(`day:${day}`)}`);
  await db.runTransaction(async transaction => {
    const [hourSnapshot, daySnapshot] = await Promise.all([transaction.get(hourRef), transaction.get(dayRef)]);
    const hourCount = Number(hourSnapshot.data()?.count || 0);
    const dayCount = Number(daySnapshot.data()?.count || 0);
    if (hourCount >= 15 || dayCount >= 30) throw new HttpsError('resource-exhausted', 'För många försök. Vänta en stund och försök igen.');
    transaction.set(hourRef, { count: hourCount + 1, expiresAt: Timestamp.fromMillis((hour + 2) * 60 * 60 * 1000) });
    transaction.set(dayRef, { count: dayCount + 1, expiresAt: Timestamp.fromMillis((day + 2) * 24 * 60 * 60 * 1000) });
  });
}

async function sendFeedbackNotice() {
  const clientId = FEEDBACK_GMAIL_CLIENT_ID.value();
  const clientSecret = FEEDBACK_GMAIL_CLIENT_SECRET.value();
  const refreshToken = FEEDBACK_GMAIL_REFRESH_TOKEN.value();
  if (!clientId || !clientSecret || !refreshToken) throw new Error('Gmail OAuth-secrets saknas.');
  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }),
  });
  const tokenPayload = await tokenResponse.json().catch(() => null);
  if (!tokenResponse.ok) {
    const error = new Error(`OAuth token endpoint svarade ${tokenResponse.status}.`);
    error.providerReason = typeof tokenPayload?.error === 'string' ? tokenPayload.error.slice(0, 80) : 'UNKNOWN';
    error.providerMessage = typeof tokenPayload?.error_description === 'string' ? tokenPayload.error_description.slice(0, 160) : null;
    throw error;
  }
  const token = tokenPayload?.access_token;
  if (typeof token !== 'string' || !token) throw new Error('OAuth-token saknas.');
  const notice = feedbackNoticeContent(FEEDBACK_INBOX_URL);
  const raw = gmailRawMessage({
    from: 'carlwilliam.wd@gmail.com',
    to: 'william@doss.se',
    ...notice,
  });
  const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ raw }),
  });
  if (!response.ok) {
    const errorPayload = await response.json().catch(() => null);
    const providerReason = typeof errorPayload?.error?.status === 'string'
      ? errorPayload.error.status.slice(0, 80)
      : 'UNKNOWN';
    const error = new Error(`Gmail API svarade ${response.status}.`);
    error.providerReason = providerReason;
    error.providerMessage = typeof errorPayload?.error?.message === 'string' ? errorPayload.error.message.slice(0, 160) : null;
    throw error;
  }
}

export const submitFeedback = onCall({
  enforceAppCheck: true,
  maxInstances: 5,
  timeoutSeconds: 30,
  secrets: [FEEDBACK_GMAIL_CLIENT_ID, FEEDBACK_GMAIL_CLIENT_SECRET, FEEDBACK_GMAIL_REFRESH_TOKEN],
}, async request => {
  let feedback;
  try { feedback = normalizeFeedback(request.data); }
  catch (error) { throw new HttpsError('invalid-argument', error.message); }
  await consumeFeedbackRateLimit(request);
  const now = Timestamp.now();
  const document = await db.collection('feedbackInbox').add({
    ...feedback,
    createdAt: now,
    status: 'Ny',
    archivedAt: null,
    notificationStatus: 'Skickar',
    notificationError: null,
  });
  try {
    await sendFeedbackNotice();
    await document.update({ notificationStatus: 'Skickad', notificationError: null });
    console.info('Feedback notice delivery succeeded', { feedbackId: document.id });
  } catch (error) {
    const statusCode = /\b(\d{3})\b/.exec(error?.message || '')?.[1] || 'konfiguration';
    const providerReason = typeof error?.providerReason === 'string' ? error.providerReason : '';
    await document.update({
      notificationStatus: 'Misslyckades',
      notificationError: `E-postnotisen kunde inte skickas (${statusCode}${providerReason ? ` · ${providerReason}` : ''}).`,
    });
    console.error('Feedback notice delivery failed', {
      code: statusCode,
      providerReason: error?.providerReason || null,
      providerMessage: error?.providerMessage || null,
      feedbackId: document.id,
    });
  }
  return { received: true };
});

export const listFeedbackInbox = onCall({ enforceAppCheck: true }, async request => {
  requireFeedbackOwner(request);
  const snapshot = await db.collection('feedbackInbox').orderBy('createdAt', 'desc').limit(100).get();
  return { items: snapshot.docs.map(document => {
    const data = document.data();
    const createdAt = data.createdAt?.toDate?.();
    const archivedAt = data.archivedAt?.toDate?.();
    const deleteAfter = data.deleteAfter?.toDate?.() || null;
    return {
      id: document.id,
      category: data.category,
      message: data.message,
      email: data.email || '',
      wantsReply: data.wantsReply === true,
      status: data.status,
      createdAt: createdAt?.toLocaleString('sv-SE', { timeZone: 'Europe/Stockholm' }) || '',
      archivedAt: archivedAt?.toLocaleDateString('sv-SE', { timeZone: 'Europe/Stockholm' }) || '',
      deleteAfter: deleteAfter?.toLocaleDateString('sv-SE', { timeZone: 'Europe/Stockholm' }) || '',
      notificationStatus: data.notificationStatus,
      notificationError: data.notificationError || '',
    };
  }) };
});

export const updateFeedbackStatus = onCall({ enforceAppCheck: true }, async request => {
  requireFeedbackOwner(request);
  const id = requireFeedbackId(request.data?.feedbackId);
  const status = request.data?.status;
  if (!FEEDBACK_STATUSES.has(status)) throw new HttpsError('invalid-argument', 'Ärendestatusen är ogiltig.');
  const ref = db.doc(`feedbackInbox/${id}`);
  const archived = status === 'Arkiverad';
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) throw new HttpsError('not-found', 'Ärendet hittades inte.');
    const archivedAt = archived ? (snapshot.data().archivedAt || Timestamp.now()) : null;
    transaction.update(ref, { status, archivedAt, deleteAfter: archived ? (snapshot.data().deleteAfter || timestampAfterTwelveMonths(archivedAt.toDate())) : null });
  });
  return { updated: true };
});

export const deleteFeedback = onCall({ enforceAppCheck: true }, async request => {
  requireFeedbackOwner(request);
  const id = requireFeedbackId(request.data?.feedbackId);
  await db.doc(`feedbackInbox/${id}`).delete();
  return { deleted: true };
});

export const purgeArchivedFeedback = onSchedule({
  region: 'europe-west1',
  schedule: 'every 24 hours',
  timeZone: 'UTC',
  timeoutSeconds: 300,
}, async () => {
  const now = Timestamp.now();
  const due = await db.collection('feedbackInbox').where('deleteAfter', '<=', now).orderBy('deleteAfter').limit(400).get();
  const writer = db.bulkWriter();
  for (const document of due.docs) {
    if (document.data().status === 'Arkiverad') writer.delete(document.ref);
  }
  const expiredRateLimits = await db.collection('feedbackRateLimits')
    .where('expiresAt', '<=', now).orderBy('expiresAt').limit(400).get();
  for (const document of expiredRateLimits.docs) writer.delete(document.ref);
  await writer.close();
  console.info('Feedback retention run completed', { archivedChecked: due.size, rateLimitsPurged: expiredRateLimits.size });
});
