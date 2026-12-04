/**
 * ============================================================================
 * FoodBridge — Shared Firebase Configuration & Service Initialization
 * File: js/firebase-config.js
 * ============================================================================
 *
 * HOW TO INCLUDE IN HTML PAGES (index.html, donor.html, ngo.html):
 * Place this script BEFORE your page-specific logic scripts (auth.js, donor.js, ngo.js)
 * at the bottom of <body> using `type="module"`:
 *
 *   <script type="module" src="js/firebase-config.js"></script>
 *   <script type="module" src="js/auth.js"></script>
 *   <script type="module" src="js/donor.js"></script>
 *
 * HOW TO USE IN OTHER JS FILES (No bundler / Webpack / Vite required):
 *   Option A (Recommended ES Module import):
 *     import { auth, db, storage } from "./firebase-config.js";
 *
 *   Option B (Global window scope):
 *     window.auth, window.db, window.storage
 *     (Wait for the "firebase-ready" event if accessed outside an ES module.)
 *
 * SETUP INSTRUCTIONS:
 * 1. Open https://console.firebase.google.com/ and select your project.
 * 2. Go to Project Settings (gear icon) -> Your Apps -> Web App (</>).
 * 3. Copy your `firebaseConfig` credentials and replace every placeholder below.
 * 4. Enable Email/Password in Authentication and create a Cloud Firestore DB.
 * ============================================================================
 */

import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { getStorage } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-storage.js";

// ----------------------------------------------------------------------------
// 1. Firebase Project Credentials (REPLACE PLACEHOLDERS WITH YOUR OWN KEYS)
// ----------------------------------------------------------------------------
const firebaseConfig = {
  apiKey: "YOUR_API_KEY",
  authDomain: "YOUR_PROJECT_ID.firebaseapp.com",
  projectId: "YOUR_PROJECT_ID",
  storageBucket: "YOUR_PROJECT_ID.appspot.com",
  messagingSenderId: "YOUR_MESSAGING_SENDER_ID",
  appId: "YOUR_APP_ID",
  measurementId: "YOUR_MEASUREMENT_ID"
};

// ----------------------------------------------------------------------------
// 2. Configuration Validation Helper
// ----------------------------------------------------------------------------
function isConfigPopulated(config) {
  const requiredKeys = ["apiKey", "authDomain", "projectId", "storageBucket", "appId"];
  return requiredKeys.every((key) => {
    const val = config[key];
    return typeof val === "string" && val.trim().length > 0 && !val.includes("YOUR_");
  });
}

// ----------------------------------------------------------------------------
// 3. Initialize App & Core Services (Singleton Safe)
// ----------------------------------------------------------------------------
const isFirebaseConfigured = isConfigPopulated(firebaseConfig);

let app = null;
let auth = null;
let db = null;
let storage = null;

try {
  // Reuse existing app instance if already initialized on the page
  app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);

  // Core Firebase services shared across FoodBridge pages
  auth = getAuth(app);
  db = getFirestore(app);
  storage = getStorage(app);

  // Expose globally on `window` for non-bundler static page access
  if (typeof window !== "undefined") {
    window.firebaseApp = app;
    window.auth = auth;
    window.db = db;
    window.storage = storage;

    // Notify any classic/deferred listeners once services are attached
    window.dispatchEvent(
      new CustomEvent("firebase-ready", {
        detail: { app, auth, db, storage, isFirebaseConfigured }
      })
    );
  }

  // Validation log for fast frontend debugging
  if (isFirebaseConfigured) {
    console.info("Firebase initialized successfully!");
  } else {
    console.warn(
      "[FoodBridge] Firebase config still contains placeholder keys. " +
      "Update `firebaseConfig` in js/firebase-config.js with your Firebase Console credentials."
    );
  }
} catch (error) {
  console.error("[FoodBridge] Failed to initialize Firebase services:", error);
}

// ----------------------------------------------------------------------------
// 4. Named ES Module Exports
// ----------------------------------------------------------------------------
export { app, auth, db, storage, isFirebaseConfigured };
