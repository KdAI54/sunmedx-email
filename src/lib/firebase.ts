import { getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import { getAuth, type Auth } from 'firebase/auth';
import { doc, getDocFromServer, getFirestore, type Firestore } from 'firebase/firestore';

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

function hasRequiredConfig(cfg: Partial<FirebaseAppletConfig> | null | undefined): cfg is FirebaseAppletConfig {
  return Boolean(cfg?.apiKey?.trim() && cfg?.projectId?.trim() && cfg?.appId?.trim());
}

let appInstance: FirebaseApp | undefined;
export let db!: Firestore;
export let auth!: Auth;
export let isFirebaseConfigured = false;

function initFirebase(cfg: FirebaseAppletConfig): void {
  appInstance = getApps()[0] ?? initializeApp(cfg);
  db = cfg.firestoreDatabaseId?.trim()
    ? getFirestore(appInstance, cfg.firestoreDatabaseId.trim())
    : getFirestore(appInstance);
  auth = getAuth(appInstance);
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
      if (!res.ok) return false;
      const runtimeCfg = (await res.json()) as Partial<FirebaseAppletConfig>;
      if (!hasRequiredConfig(runtimeCfg)) return false;
      initFirebase({
        apiKey: runtimeCfg.apiKey.trim(),
        authDomain:
          runtimeCfg.authDomain?.trim() || `${runtimeCfg.projectId.trim()}.firebaseapp.com`,
        projectId: runtimeCfg.projectId.trim(),
        storageBucket: runtimeCfg.storageBucket?.trim() || '',
        messagingSenderId: runtimeCfg.messagingSenderId?.trim() || '',
        appId: runtimeCfg.appId.trim(),
        firestoreDatabaseId: runtimeCfg.firestoreDatabaseId?.trim() || '',
      });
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
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
