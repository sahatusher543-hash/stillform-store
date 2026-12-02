# STILLFORM Firebase Setup Guide

Your project uses **Firebase** (`still-form`) for the storefront catalogue, admin studio (`/admin`), orders, and image uploads.

## 1. Enable Authentication (Email/Password)

1. Open [Firebase Console](https://console.firebase.google.com/) and select your **still-form** project.
2. Go to **Build → Authentication → Get started**.
3. Under **Sign-in method**, click **Email/Password**, toggle **Enable** on, and save.
4. Go to **Users → Add user** and create your administrator account (email + password).
   - Keep public sign-ups closed (never add a public sign-up page).

## 2. Publish Firestore Security Rules

1. Go to **Build → Firestore Database → Rules**.
2. Copy the contents of `firestore.rules` from the repository root and paste it into the editor.
3. Click **Publish**.

## 3. Enable Storage (for Dashboard Image Uploads)

1. Go to **Build → Storage → Get started** (if your project is on the Spark plan and Storage asks for Blaze, existing demo photos in `public/media/` still work without Storage).
2. Open **Storage → Rules**, paste the contents of `storage.rules`, and click **Publish**.

## 4. Initialize Store Data from `/admin`

1. Run `npm run dev` and open `/admin` (e.g. `http://localhost:5173/admin`).
2. Sign in with the email and password you created in Step 1.
3. Click **Initialize store & claim admin** — this seeds Firestore (`store/config`, `store/private`, and `products/*`) with the starter collection and marks your account as administrator in `admins/{uid}`.
4. In **Studio → Settings → Checkout**, turn on a payment method when you are ready to accept orders.

## 5. Deploying to Vercel

When deploying to Vercel from GitHub, add these **Environment Variables** in **Vercel → Project Settings → Environment Variables** (from `.env.local` / Firebase Project Settings):

- `VITE_FIREBASE_API_KEY`
- `VITE_FIREBASE_AUTH_DOMAIN`
- `VITE_FIREBASE_PROJECT_ID`
- `VITE_FIREBASE_STORAGE_BUCKET`
- `VITE_FIREBASE_MESSAGING_SENDER_ID`
- `VITE_FIREBASE_APP_ID`
- `VITE_FIREBASE_MEASUREMENT_ID`
