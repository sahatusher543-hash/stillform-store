import { Link } from "react-router";
import { Wordmark } from "@/components/Wordmark";

/** Shown at /admin while the store runs without Firebase configuration. */
export default function SetupPage() {
  const steps = [
    ["Create a Firebase project", "Enable Cloud Firestore, Authentication (Email/Password), and Storage in the Firebase Console."],
    ["Publish security rules", "Paste firestore.rules into Firestore → Rules and storage.rules into Storage → Rules."],
    ["Create an administrator user", "In Authentication → Users, add an account with your email and password."],
    ["Add your Firebase config", "Copy .env.example to .env.local and fill in the VITE_FIREBASE_* values from Project Settings."],
    ["Restart and initialize", "Restart npm run dev, sign in at /admin, and click Initialize store & claim admin to seed Firestore."],
  ];
  return (
    <div className="min-h-svh bg-plaster px-6 py-16">
      <div className="mx-auto flex max-w-2xl flex-col gap-10">
        <Wordmark name="STILLFORM" className="text-[13px]" />
        <div className="flex flex-col gap-3">
          <p className="label text-muted-foreground">Studio</p>
          <h1 className="type-wide text-[clamp(2rem,4vw,3rem)] font-extralight leading-tight">Connect your store to open the dashboard.</h1>
          <p className="text-[15px] leading-relaxed text-muted-foreground">
            The storefront is running on its demo collection. The dashboard needs a Firebase project to save products, photos and orders.
          </p>
        </div>
        <ol className="flex flex-col divide-y divide-ink/10 border-y border-ink/10">
          {steps.map(([title, body], i) => (
            <li key={title} className="grid grid-cols-[2.5rem_1fr] gap-2 py-5">
              <span className="tabular text-[13px] text-muted-foreground">{String(i + 1).padStart(2, "0")}</span>
              <div>
                <p className="text-[15px] font-medium">{title}</p>
                <p className="mt-1 text-[14px] leading-relaxed text-muted-foreground">{body}</p>
              </div>
            </li>
          ))}
        </ol>
        <p className="text-[14px] text-muted-foreground">
          Full instructions: <code className="text-ink">docs/FIREBASE-SETUP.md</code>. <Link to="/" className="underline underline-offset-2">Back to the store</Link>
        </p>
      </div>
    </div>
  );
}
