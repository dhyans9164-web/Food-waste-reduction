/**
 * ============================================================================
 * FoodBridge — Authentication, Session Persistence & Role-Based Routing
 * File: js/auth.js
 * ============================================================================
 *
 * Dependencies:
 *   Must be loaded AFTER `js/firebase-config.js` so `window.auth` and
 *   `window.db` are initialized:
 *     <script type="module" src="js/firebase-config.js"></script>
 *     <script type="module" src="js/auth.js"></script>
 *
 * Exposes globally on `window` (and via ES module exports):
 *   - signUpUser(fullName, email, password, accountType)
 *   - loginUser(email, password)
 *   - logoutUser()
 *   - handleRoleRouting(user)
 *   - protectRoute(requiredRole)
 * ============================================================================
 */

import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  updateProfile
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";

import {
  doc,
  setDoc,
  getDoc,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

// ----------------------------------------------------------------------------
// 1. Constants & Internal Session Guards
// ----------------------------------------------------------------------------
const SESSION_STORAGE_KEY = "foodbridge_user_session";

const ROUTE_MAP = {
  donor: "donor.html",
  ngo: "ngo.html",
  landing: "index.html"
};

/**
 * Prevents `onAuthStateChanged` from racing ahead of `setDoc` while a brand-new
 * account's Firestore profile is still being written during sign-up.
 */
let isProvisioningProfile = false;
let isRedirecting = false;

function getFirebaseInstances() {
  const auth = window.auth;
  const db = window.db;
  if (!auth || !db) {
    throw new Error(
      "Firebase services are not initialized. Ensure js/firebase-config.js is loaded before js/auth.js."
    );
  }
  return { auth, db };
}

function getCurrentPageName() {
  const path = window.location.pathname;
  const file = path.substring(path.lastIndexOf("/") + 1).toLowerCase();
  return file === "" ? "index.html" : file;
}

function navigateTo(targetPage) {
  const currentPage = getCurrentPageName();
  if (currentPage === targetPage.toLowerCase() || isRedirecting) {
    return;
  }
  isRedirecting = true;
  window.location.replace(targetPage);
}

// ----------------------------------------------------------------------------
// 2. Friendly Error Mapper & Non-Intrusive Toast Helper
// ----------------------------------------------------------------------------
function mapFirebaseAuthError(error) {
  const code = error && error.code ? error.code : "";

  const errorMessages = {
    "auth/invalid-credential": "Invalid email or password. Please double-check your credentials.",
    "auth/user-not-found": "No account was found with that email address.",
    "auth/wrong-password": "Incorrect password. Please try again.",
    "auth/email-already-in-use": "An account with this email already exists. Try logging in instead.",
    "auth/invalid-email": "Please enter a valid email address.",
    "auth/weak-password": "Password is too weak. Use at least 6 characters.",
    "auth/too-many-requests": "Too many unsuccessful attempts. Please wait a moment and try again.",
    "auth/user-disabled": "This account has been disabled. Please contact support.",
    "auth/network-request-failed": "Network error detected. Check your internet connection and retry.",
    "auth/operation-not-allowed": "Email/Password sign-in is not enabled in Firebase Console."
  };

  return errorMessages[code] || error?.message || "An unexpected authentication error occurred.";
}

function showAuthToast(title, message, variant = "error") {
  let container = document.getElementById("toast-container");
  if (!container) {
    container = document.createElement("div");
    container.id = "toast-container";
    container.setAttribute("aria-live", "polite");
    container.style.cssText =
      "position:fixed;bottom:20px;right:20px;z-index:9999;display:flex;flex-direction:column;gap:10px;max-width:360px;";
    document.body.appendChild(container);
  }

  const isError = variant === "error";
  const accent = isError ? "#DC2626" : "#059669";
  const bgTint = isError ? "#FEF2F2" : "#ECFDF5";

  const toast = document.createElement("div");
  toast.setAttribute("role", "status");
  toast.style.cssText = `background:#FFFFFF;border:1px solid ${
    isError ? "#FECACA" : "#A7F3D0"
  };border-radius:14px;padding:12px 14px;box-shadow:0 12px 30px -8px rgba(15,23,42,0.18);display:flex;align-items:flex-start;gap:10px;font-family:Inter,system-ui,sans-serif;`;

  toast.innerHTML = `
    <span style="width:10px;height:10px;margin-top:5px;border-radius:9999px;background:${accent};box-shadow:0 0 0 4px ${bgTint};flex-shrink:0;"></span>
    <div style="flex:1;min-width:0;">
      <div style="font-size:13px;font-weight:700;color:#0F172A;"></div>
      <div style="font-size:12px;color:#475569;margin-top:2px;line-height:1.45;"></div>
    </div>
  `;

  toast.querySelector("div > div:first-child").textContent = title;
  toast.querySelector("div > div:last-child").textContent = message;

  container.appendChild(toast);
  setTimeout(() => {
    toast.style.transition = "opacity 200ms ease, transform 200ms ease";
    toast.style.opacity = "0";
    toast.style.transform = "translateY(8px)";
    setTimeout(() => toast.remove(), 220);
  }, 4500);
}

// ----------------------------------------------------------------------------
// 3. Unified Authentication Functions
// ----------------------------------------------------------------------------

/**
 * Provisions a new Firebase Auth account and writes the user's role profile
 * document to Cloud Firestore (`users/{uid}`).
 *
 * @param {string} fullName
 * @param {string} email
 * @param {string} password
 * @param {'donor'|'ngo'} accountType
 * @returns {Promise<{ user: import('firebase/auth').User, role: 'donor'|'ngo' }>}
 */
async function signUpUser(fullName, email, password, accountType) {
  const { auth, db } = getFirebaseInstances();

  const normalizedName = String(fullName || "").trim();
  const normalizedEmail = String(email || "").trim().toLowerCase();
  const rawRole = String(accountType || "").trim().toLowerCase();
  const role = rawRole === "donor" ? "donor" : rawRole === "ngo" || rawRole === "receiver" ? "ngo" : null;

  if (!normalizedName) {
    throw new Error("Please enter your full name.");
  }
  if (!role) {
    throw new Error("Please select a valid account type (Donor or NGO).");
  }

  isProvisioningProfile = true;

  try {
    const userCredential = await createUserWithEmailAndPassword(auth, normalizedEmail, password);
    const { user } = userCredential;

    // Keep Firebase Auth displayName synced with Firestore profile
    await updateProfile(user, { displayName: normalizedName });

    // Persist authoritative role profile in Firestore `users` collection
    await setDoc(doc(db, "users", user.uid), {
      uid: user.uid,
      fullName: normalizedName,
      email: normalizedEmail,
      role,
      createdAt: serverTimestamp()
    });

    sessionStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ uid: user.uid, fullName: normalizedName, email: normalizedEmail, role })
    );

    showAuthToast("Account Created", `Welcome to FoodBridge, ${normalizedName}!`, "success");
    await handleRoleRouting(user);

    return { user, role };
  } catch (error) {
    const friendlyMessage = mapFirebaseAuthError(error);
    showAuthToast("Sign-Up Failed", friendlyMessage, "error");
    throw new Error(friendlyMessage);
  } finally {
    isProvisioningProfile = false;
  }
}

/**
 * Authenticates an existing user with Email & Password and routes by role.
 *
 * @param {string} email
 * @param {string} password
 * @returns {Promise<import('firebase/auth').User>}
 */
async function loginUser(email, password) {
  const { auth } = getFirebaseInstances();
  const normalizedEmail = String(email || "").trim().toLowerCase();

  try {
    const userCredential = await signInWithEmailAndPassword(auth, normalizedEmail, password);
    showAuthToast("Welcome Back", "Signed in successfully. Loading your dashboard...", "success");
    await handleRoleRouting(userCredential.user);
    return userCredential.user;
  } catch (error) {
    const friendlyMessage = mapFirebaseAuthError(error);
    showAuthToast("Login Failed", friendlyMessage, "error");
    throw new Error(friendlyMessage);
  }
}

/**
 * Signs out the active user, clears local session storage, and returns to landing.
 */
async function logoutUser() {
  try {
    const { auth } = getFirebaseInstances();
    await signOut(auth);
  } catch (error) {
    console.error("[FoodBridge Auth] Error during sign-out:", error);
  } finally {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
    localStorage.removeItem(SESSION_STORAGE_KEY);
    navigateTo(ROUTE_MAP.landing);
  }
}

// ----------------------------------------------------------------------------
// 4. Intelligent Role-Based Routing & Route Protection
// ----------------------------------------------------------------------------

/**
 * Fetches the authenticated user's profile from Firestore `users/{uid}` and
 * redirects strictly based on `role` ('donor' vs 'ngo').
 *
 * @param {import('firebase/auth').User} user
 * @returns {Promise<'donor'|'ngo'|null>}
 */
async function handleRoleRouting(user) {
  if (!user || !user.uid) {
    return null;
  }

  try {
    const { auth, db } = getFirebaseInstances();
    const userSnap = await getDoc(doc(db, "users", user.uid));

    if (!userSnap.exists()) {
      console.warn("[FoodBridge Auth] No user profile found in Firestore for UID:", user.uid);
      showAuthToast(
        "Profile Missing",
        "Your account role profile could not be found. Please sign up again or contact support.",
        "error"
      );
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
      await signOut(auth);
      navigateTo(ROUTE_MAP.landing);
      return null;
    }

    const profile = userSnap.data();
    const role = profile.role;

    sessionStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({
        uid: user.uid,
        fullName: profile.fullName || user.displayName || "",
        email: profile.email || user.email || "",
        role
      })
    );

    if (role === "donor") {
      navigateTo(ROUTE_MAP.donor);
      return "donor";
    }

    if (role === "ngo") {
      navigateTo(ROUTE_MAP.ngo);
      return "ngo";
    }

    // Invalid or unrecognized role value
    showAuthToast(
      "Unauthorized Role",
      "Your account does not have a valid Donor or NGO role assigned.",
      "error"
    );
    await signOut(auth);
    navigateTo(ROUTE_MAP.landing);
    return null;
  } catch (error) {
    console.error("[FoodBridge Auth] Role routing failed:", error);
    showAuthToast("Routing Error", mapFirebaseAuthError(error), "error");
    if (getCurrentPageName() !== ROUTE_MAP.landing) {
      navigateTo(ROUTE_MAP.landing);
    }
    return null;
  }
}

/**
 * Verifies whether the current session is authorized for a protected page.
 * Boots unauthenticated users back to `index.html`, and redirects mismatched
 * roles to their proper dashboard.
 *
 * @param {'donor'|'ngo'|null} requiredRole
 * @returns {Promise<{ user: import('firebase/auth').User, role: string } | null>}
 */
async function protectRoute(requiredRole = null) {
  const { auth } = getFirebaseInstances();

  const currentUser = await new Promise((resolve) => {
    if (auth.currentUser) {
      resolve(auth.currentUser);
      return;
    }
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      unsubscribe();
      resolve(user);
    });
  });

  if (!currentUser) {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
    navigateTo(ROUTE_MAP.landing);
    return null;
  }

  const actualRole = await handleRoleRouting(currentUser);
  if (!actualRole) {
    return null;
  }

  if (requiredRole && actualRole !== requiredRole) {
    showAuthToast(
      "Access Redirected",
      `Redirecting you to your ${actualRole.toUpperCase()} dashboard.`,
      "error"
    );
    navigateTo(ROUTE_MAP[actualRole] || ROUTE_MAP.landing);
    return null;
  }

  return { user: currentUser, role: actualRole };
}

// ----------------------------------------------------------------------------
// 5. Global Session Listener & Automatic Page Guards
// ----------------------------------------------------------------------------
function initAuthSessionMonitor() {
  const { auth } = getFirebaseInstances();

  onAuthStateChanged(auth, async (user) => {
    // Wait if `signUpUser` is currently writing the Firestore profile document
    if (isProvisioningProfile) {
      return;
    }

    const currentPage = getCurrentPageName();
    const isLandingPage = currentPage === "index.html";
    const isDonorPage = currentPage === "donor.html";
    const isNgoPage = currentPage === "ngo.html";

    if (user) {
      // Logged-in user on public landing page -> route directly to dashboard
      if (isLandingPage) {
        await handleRoleRouting(user);
        return;
      }

      // Logged-in user on a protected dashboard -> verify matching role
      if (isDonorPage || isNgoPage) {
        const expectedRole = isDonorPage ? "donor" : "ngo";
        const resolvedRole = await handleRoleRouting(user);
        if (resolvedRole && resolvedRole !== expectedRole) {
          navigateTo(ROUTE_MAP[resolvedRole]);
        }
      }
    } else {
      // Unauthenticated visitor on a protected dashboard -> boot to landing page
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
      if (isDonorPage || isNgoPage) {
        navigateTo(ROUTE_MAP.landing);
      }
    }
  });

  // Wire up any logout buttons marked with [data-action="logout"] or #logout-btn
  document.querySelectorAll('[data-action="logout"], #logout-btn').forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      logoutUser();
    });
  });
}

// Initialize monitor immediately if firebase-config.js is ready, else wait for event
if (window.auth && window.db) {
  initAuthSessionMonitor();
} else {
  window.addEventListener("firebase-ready", initAuthSessionMonitor, { once: true });
}

// ----------------------------------------------------------------------------
// 6. Global Window Attachment & ES Module Exports
// ----------------------------------------------------------------------------
if (typeof window !== "undefined") {
  window.signUpUser = signUpUser;
  window.loginUser = loginUser;
  window.logoutUser = logoutUser;
  window.handleRoleRouting = handleRoleRouting;
  window.protectRoute = protectRoute;
}

export {
  signUpUser,
  loginUser,
  logoutUser,
  handleRoleRouting,
  protectRoute,
  mapFirebaseAuthError
};
