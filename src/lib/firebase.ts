import { getAnalytics, isSupported, type Analytics } from "firebase/analytics";
import { getApps, initializeApp, type FirebaseApp } from "firebase/app";
import { getAuth, type Auth } from "firebase/auth";
import { getFirestore, type Firestore } from "firebase/firestore";
import { getStorage, type FirebaseStorage } from "firebase/storage";

// The browser holds only the public Firebase Web App config. Access control is
// enforced by Firestore & Storage Security Rules (firestore.rules, storage.rules)
// and Firebase Authentication. Never place Admin SDK service-account keys here.

const env = import.meta.env;

const firebaseConfig = {
  apiKey: (env.VITE_FIREBASE_API_KEY as string | undefined) || "",
  authDomain: (env.VITE_FIREBASE_AUTH_DOMAIN as string | undefined) || "",
  projectId: (env.VITE_FIREBASE_PROJECT_ID as string | undefined) || "",
  storageBucket: (env.VITE_FIREBASE_STORAGE_BUCKET as string | undefined) || "",
  messagingSenderId: (env.VITE_FIREBASE_MESSAGING_SENDER_ID as string | undefined) || "",
  appId: (env.VITE_FIREBASE_APP_ID as string | undefined) || "",
  measurementId: (env.VITE_FIREBASE_MEASUREMENT_ID as string | undefined) || "",
};

/** True when the store is configured to use Firebase; false in demo mode. */
export const backendConfigured = Boolean(firebaseConfig.apiKey && firebaseConfig.projectId);

export const firebaseApp: FirebaseApp | null = backendConfigured
  ? (getApps()[0] ?? initializeApp(firebaseConfig))
  : null;

export const auth: Auth | null = firebaseApp ? getAuth(firebaseApp) : null;
export const db: Firestore | null = firebaseApp ? getFirestore(firebaseApp) : null;
export const storage: FirebaseStorage | null = firebaseApp && firebaseConfig.storageBucket ? getStorage(firebaseApp) : null;

let analyticsPromise: Promise<Analytics | null> | null = null;
export function initAnalytics(): Promise<Analytics | null> {
  if (!firebaseApp || !firebaseConfig.measurementId || typeof window === "undefined") return Promise.resolve(null);
  analyticsPromise ??= isSupported()
    .then((ok) => (ok ? getAnalytics(firebaseApp) : null))
    .catch(() => null);
  return analyticsPromise;
}

if (backendConfigured && typeof window !== "undefined") {
  void initAnalytics();
}

export class BackendError extends Error {
  readonly code?: string;
  readonly detail?: string;
  constructor(error: { message: string; code?: string; details?: string | null; hint?: string | null }) {
    super(error.message);
    this.name = "BackendError";
    this.code = error.code;
    this.detail = error.details ?? undefined;
  }
}

/** Calls a Firebase-backed storefront/admin operation, throwing BackendError on failure. */
export async function call<T>(fn: string, args?: Record<string, unknown>): Promise<T> {
  if (!db) throw new BackendError({ message: "backend_not_configured" });
  const { firebaseCall } = await import("./firebase-api");
  return firebaseCall<T>(fn, args);
}

/** Runs a Firebase-backed checkout/action invocation, throwing BackendError on failure. */
export async function invoke<T>(fn: string, body: Record<string, unknown>): Promise<T> {
  if (!db) throw new BackendError({ message: "backend_not_configured" });
  const { firebaseInvoke } = await import("./firebase-api");
  return firebaseInvoke<T>(fn, body);
}
