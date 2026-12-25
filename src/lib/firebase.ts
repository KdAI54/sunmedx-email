import { getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import { getAuth, type Auth } from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  type Firestore,
} from 'firebase/firestore';

export interface FirebaseAppletConfig {
  projectId: string;
  appId: string;
  apiKey: string;
  authDomain: string;
  firestoreDatabaseId: string;
  storageBucket?: string;
  messagingSenderId?: string;
}

const localConfigModules = import.meta.glob('../../firebase-applet-config.json', {
  eager: true,
  import: 'default',
}) as Record<string, FirebaseAppletConfig>;

const fileConfig = localConfigModules['../../firebase-applet-config.json'];

const buildFirebaseConfig: FirebaseAppletConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || fileConfig?.apiKey || '',
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || fileConfig?.authDomain || '',
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || fileConfig?.projectId || '',
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || fileConfig?.storageBucket || '',
  messagingSenderId:
    import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || fileConfig?.messagingSenderId || '',
  appId: import.meta.env.VITE_FIREBASE_APP_ID || fileConfig?.appId || '',
  firestoreDatabaseId:
    import.meta.env.VITE_FIREBASE_FIRESTORE_DATABASE_ID || fileConfig?.firestoreDatabaseId || '',
};

function isLikelyInvalidDbId(dbId: string | undefined): boolean {
  const val = (dbId || '').trim().toLowerCase();
  return !val || val.includes('.firebasestorage.app') || val.includes('.appspot.com');
}

function hasRequiredConfig(cfg: Partial<FirebaseAppletConfig> | null | undefined): cfg is FirebaseAppletConfig {
  return Boolean(
    cfg?.apiKey?.trim() &&
      cfg?.projectId?.trim() &&
      cfg?.appId?.trim() &&
      !isLikelyInvalidDbId(cfg?.firestoreDatabaseId)
  );
}

let appInstance: FirebaseApp | undefined;
export let db!: Firestore;
export let auth!: Auth;
export let isFirebaseConfigured = false;
export let activeDatabaseId = '';

function initFirebase(cfg: FirebaseAppletConfig): void {
  const cleanDbId = isLikelyInvalidDbId(cfg.firestoreDatabaseId)
    ? ''
    : cfg.firestoreDatabaseId.trim();
  appInstance = getApps()[0] ?? initializeApp(cfg);
  if (typeof window !== 'undefined') {
    try {
      const settings = { experimentalAutoDetectLongPolling: true };
      db = cleanDbId
        ? initializeFirestore(appInstance, settings, cleanDbId)
        : initializeFirestore(appInstance, settings);
    } catch {
      db = cleanDbId ? getFirestore(appInstance, cleanDbId) : getFirestore(appInstance);
    }
  } else {
    db = cleanDbId ? getFirestore(appInstance, cleanDbId) : getFirestore(appInstance);
  }
  auth = getAuth(appInstance);
  activeDatabaseId = cleanDbId || '(default)';
  isFirebaseConfigured = true;
  void testConnection();
}

if (hasRequiredConfig(buildFirebaseConfig)) {
  initFirebase(buildFirebaseConfig);
}

let runtimeInitPromise: Promise<boolean> | null = null;

export async function ensureFirebaseReady(): Promise<boolean> {
  if (isFirebaseConfigured) return true;
  if (runtimeInitPromise) return runtimeInitPromise;

  runtimeInitPromise = (async () => {
    try {
      const res = await fetch('/api/firebase-config');
      const runtimeCfg = res.ok
        ? ((await res.json()) as Partial<FirebaseAppletConfig>)
        : {};

      const merged: FirebaseAppletConfig = {
        apiKey: (runtimeCfg.apiKey || buildFirebaseConfig.apiKey || '').trim(),
        authDomain: (
          runtimeCfg.authDomain ||
          buildFirebaseConfig.authDomain ||
          ((runtimeCfg.projectId || buildFirebaseConfig.projectId)
            ? `${(runtimeCfg.projectId || buildFirebaseConfig.projectId).trim()}.firebaseapp.com`
            : '')
        ).trim(),
        projectId: (runtimeCfg.projectId || buildFirebaseConfig.projectId || '').trim(),
        storageBucket: (runtimeCfg.storageBucket || buildFirebaseConfig.storageBucket || '').trim(),
        messagingSenderId: (
          runtimeCfg.messagingSenderId ||
          buildFirebaseConfig.messagingSenderId ||
          ''
        ).trim(),
        appId: (runtimeCfg.appId || buildFirebaseConfig.appId || '').trim(),
        firestoreDatabaseId: (
          (!isLikelyInvalidDbId(runtimeCfg.firestoreDatabaseId)
            ? runtimeCfg.firestoreDatabaseId
            : !isLikelyInvalidDbId(buildFirebaseConfig.firestoreDatabaseId)
            ? buildFirebaseConfig.firestoreDatabaseId
            : '') || ''
        ).trim(),
      };

      if (!merged.apiKey || !merged.projectId || !merged.appId) {
        return false;
      }

      initFirebase(merged);
      return true;
    } catch {
      return false;
    }
  })();

  return runtimeInitPromise;
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const currentUser = auth?.currentUser;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: currentUser?.uid,
      email: currentUser?.email,
      emailVerified: currentUser?.emailVerified,
      isAnonymous: currentUser?.isAnonymous,
      tenantId: currentUser?.tenantId,
      providerInfo:
        currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testConnection(): Promise<void> {
  if (!db) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.warn(
        'Firestore could not reach firestore.googleapis.com from this browser. Check your network, VPN, ad-blocker, or firewall settings.'
      );
    }
  }
}
