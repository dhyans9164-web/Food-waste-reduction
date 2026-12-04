/**
 * ============================================================================
 * FoodBridge — NGO / Receiver Live Feed & Reservations Data Layer
 * File: js/ngo.js
 * ============================================================================
 *
 * Dependencies:
 *   Load AFTER `js/firebase-config.js` (and `js/auth.js`) so `window.auth` and
 *   `window.db` are initialized:
 *     <script type="module" src="js/firebase-config.js"></script>
 *     <script type="module" src="js/auth.js"></script>
 *     <script type="module" src="js/ngo.js"></script>
 *
 * Exposes globally on `window` (and via ES module exports):
 *   - claimFoodPosting(postingId)
 *   - startAvailableFoodFeed()
 *   - startMyClaimsFeed(ngoUid)
 *   - stopNgoFeeds()
 * ============================================================================
 */

import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  collection,
  doc,
  getDoc,
  updateDoc,
  query,
  where,
  orderBy,
  onSnapshot,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

// ----------------------------------------------------------------------------
// 1. Constants & Module State
// ----------------------------------------------------------------------------
const COLLECTION_NAME = "food_postings";

let unsubscribeAvailableFeed = null;
let unsubscribeMyClaimsFeed = null;
let latestAvailableItems = [];
let activeCategoryFilter = "All";
let searchTerm = "";
let cachedNgoName = null;

function getFirebaseServices() {
  const auth = window.auth;
  const db = window.db;
  if (!auth || !db) {
    throw new Error(
      "Firebase services (`window.auth`, `window.db`) are not initialized. Load js/firebase-config.js first."
    );
  }
  return { auth, db };
}

// ----------------------------------------------------------------------------
// 2. UI Helpers: Escaping, Formatting & Toast Alerts
// ----------------------------------------------------------------------------
function escapeHTML(value) {
  const div = document.createElement("div");
  div.textContent = value == null ? "" : String(value);
  return div.innerHTML;
}

function showNgoToast(title, message, variant = "success") {
  let container = document.getElementById("toast-container");
  if (!container) {
    container = document.createElement("div");
    container.id = "toast-container";
    container.setAttribute("aria-live", "polite");
    container.style.cssText =
      "position:fixed;bottom:20px;right:20px;z-index:9999;display:flex;flex-direction:column;gap:10px;max-width:360px;";
    document.body.appendChild(container);
  }

  const paletteMap = {
    success: { dot: "#059669", ring: "#ECFDF5", border: "#A7F3D0" },
    warning: { dot: "#D97706", ring: "#FFFBEB", border: "#FDE68A" },
    error: { dot: "#DC2626", ring: "#FEF2F2", border: "#FECACA" }
  };
  const palette = paletteMap[variant] || paletteMap.success;

  const toast = document.createElement("div");
  toast.setAttribute("role", "status");
  toast.style.cssText = `background:#FFFFFF;border:1px solid ${palette.border};border-radius:14px;padding:12px 14px;box-shadow:0 12px 30px -8px rgba(15,23,42,0.16);display:flex;align-items:flex-start;gap:10px;font-family:Inter,system-ui,sans-serif;pointer-events:auto;`;
  toast.innerHTML = `
    <span style="width:10px;height:10px;margin-top:5px;border-radius:9999px;background:${palette.dot};box-shadow:0 0 0 4px ${palette.ring};flex-shrink:0;"></span>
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
  }, 4400);
}

function formatPickupWindow(pickupWindow) {
  if (!pickupWindow) return "Flexible pickup window";
  let dateObj = null;

  if (typeof pickupWindow.toDate === "function") {
    dateObj = pickupWindow.toDate();
  } else if (pickupWindow instanceof Date) {
    dateObj = pickupWindow;
  } else if (typeof pickupWindow === "string") {
    const parsed = new Date(pickupWindow);
    if (!isNaN(parsed.getTime())) {
      dateObj = parsed;
    } else {
      return pickupWindow;
    }
  }

  if (!dateObj || isNaN(dateObj.getTime())) return String(pickupWindow);

  return dateObj.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  });
}

function getCategoryBadgeClasses(category) {
  switch (category) {
    case "Bakery":
      return "bg-amber-100 text-amber-800 border-amber-200";
    case "Produce":
      return "bg-emerald-100 text-emerald-800 border-emerald-200";
    case "Prepared Meals":
    case "Meals":
      return "bg-orange-100 text-orange-800 border-orange-200";
    case "Dairy":
      return "bg-sky-100 text-sky-800 border-sky-200";
    default:
      return "bg-slate-100 text-slate-700 border-slate-200";
  }
}

async function resolveNgoName(user, db) {
  if (cachedNgoName) return cachedNgoName;

  const domOrg = document.getElementById("ngo-org-name")?.textContent?.trim();
  try {
    const snap = await getDoc(doc(db, "users", user.uid));
    if (snap.exists()) {
      const data = snap.data();
      cachedNgoName = data.organization || data.fullName || user.displayName || domOrg || "Partner NGO";
      return cachedNgoName;
    }
  } catch (err) {
    console.warn("[FoodBridge NGO] Unable to resolve NGO display name:", err);
  }

  cachedNgoName = user.displayName || domOrg || user.email || "Partner NGO";
  return cachedNgoName;
}

// ----------------------------------------------------------------------------
// 3. UI Rendering: Available Food Feed & My Claims
// ----------------------------------------------------------------------------
function buildAvailableCardHTML(item) {
  const catClasses = getCategoryBadgeClasses(item.category);
  const pickupText = formatPickupWindow(item.pickupWindow);

  return `
    <article
      data-posting-id="${escapeHTML(item.id)}"
      class="custom-card flex flex-col justify-between rounded-2xl border border-emerald-100 bg-white p-5 shadow-card transition duration-200"
    >
      <div>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-bold ${catClasses}">
            ${escapeHTML(item.category || "Surplus")}
          </span>
          <span class="status-badge badge-available">
            Available
          </span>
        </div>

        <h3 class="mt-3.5 font-display text-lg font-bold text-slate-900 leading-snug">
          ${escapeHTML(item.title)}
        </h3>

        <p class="mt-1 text-xs font-semibold text-emerald-700">
          Donor: ${escapeHTML(item.donorName || "Local Partner")}
        </p>

        <dl class="mt-4 space-y-2 border-t border-slate-100 pt-3.5 text-xs text-slate-600">
          <div class="flex items-center justify-between gap-2">
            <dt class="text-slate-500">Quantity</dt>
            <dd class="font-semibold text-slate-900">${escapeHTML(item.quantity)}</dd>
          </div>
          <div class="flex items-center justify-between gap-2">
            <dt class="text-slate-500">Pickup Window</dt>
            <dd class="font-semibold text-amber-800">${escapeHTML(pickupText)}</dd>
          </div>
          ${
            item.pickupInstructions
              ? `
                <div class="pt-1 text-slate-500">
                  <span class="font-semibold text-slate-700">Notes:</span>
                  ${escapeHTML(item.pickupInstructions)}
                </div>
              `
              : ""
          }
        </dl>
      </div>

      <div class="mt-5 pt-3 border-t border-slate-100">
        <button
          type="button"
          data-claim-id="${escapeHTML(item.id)}"
          onclick="window.claimFoodPosting && window.claimFoodPosting('${escapeHTML(item.id)}')"
          class="claim-food-btn w-full inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-bold text-white shadow-sm transition hover:bg-emerald-700 active:scale-[0.98] focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
        >
          <span>Claim Food</span>
        </button>
      </div>
    </article>
  `;
}

function renderAvailableFeed() {
  const feedContainer =
    document.getElementById("ngo-available-feed") ||
    document.getElementById("food-feed-grid");
  const emptyState = document.getElementById("ngo-feed-empty");
  const countBadge = document.getElementById("available-feed-count");

  const q = searchTerm.trim().toLowerCase();
  const filtered = latestAvailableItems.filter((item) => {
    const matchesCat = activeCategoryFilter === "All" || item.category === activeCategoryFilter;
    const matchesSearch =
      !q ||
      (item.title || "").toLowerCase().includes(q) ||
      (item.donorName || "").toLowerCase().includes(q) ||
      (item.category || "").toLowerCase().includes(q);
    return matchesCat && matchesSearch;
  });

  if (countBadge) {
    countBadge.textContent = String(filtered.length);
  }

  if (!feedContainer) return;

  feedContainer.innerHTML = "";

  if (filtered.length === 0) {
    if (emptyState) emptyState.classList.remove("hidden");
    return;
  }

  if (emptyState) emptyState.classList.add("hidden");
  feedContainer.innerHTML = filtered.map(buildAvailableCardHTML).join("");

  if (window.lucide && typeof window.lucide.createIcons === "function") {
    window.lucide.createIcons({ nodes: [feedContainer] });
  }
}

function renderMyClaimsFeed(claims) {
  const claimsContainer =
    document.getElementById("ngo-claims-feed") ||
    document.getElementById("my-claims-grid");
  const claimsEmpty = document.getElementById("ngo-claims-empty");
  const claimsCountBadge = document.getElementById("my-claims-count");

  if (claimsCountBadge) {
    claimsCountBadge.textContent = String(claims.length);
  }

  if (!claimsContainer) return;

  claimsContainer.innerHTML = "";

  if (claims.length === 0) {
    if (claimsEmpty) claimsEmpty.classList.remove("hidden");
    return;
  }

  if (claimsEmpty) claimsEmpty.classList.add("hidden");

  claimsContainer.innerHTML = claims
    .map((item) => {
      const isPickedUp = item.status === "picked_up";
      const badgeClass = isPickedUp ? "status-badge badge-completed" : "status-badge badge-claimed";
      const statusText = isPickedUp ? "Picked Up" : "Claimed - Pickup Pending";

      return `
        <article
          data-claim-card-id="${escapeHTML(item.id)}"
          class="custom-card ${isPickedUp ? "custom-card--muted" : ""} rounded-2xl border ${
            isPickedUp ? "border-slate-200" : "border-amber-200/80"
          } bg-white p-5 shadow-card"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="inline-flex items-center rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-bold text-slate-700">
              ${escapeHTML(item.category || "Surplus")}
            </span>
            <span class="${badgeClass}">
              ${escapeHTML(statusText)}
            </span>
          </div>

          <h3 class="mt-3 font-display text-base font-bold text-slate-900">
            ${escapeHTML(item.title)}
          </h3>

          <p class="mt-1 text-xs font-semibold text-slate-600">
            Donor: ${escapeHTML(item.donorName || "Local Partner")}
          </p>

          <div class="mt-3 rounded-xl bg-slate-50 p-3 text-xs text-slate-600 space-y-1">
            <div><strong>Quantity:</strong> ${escapeHTML(item.quantity)}</div>
            <div><strong>Pickup Window:</strong> ${escapeHTML(formatPickupWindow(item.pickupWindow))}</div>
            ${
              item.pickupInstructions
                ? `<div><strong>Instructions:</strong> ${escapeHTML(item.pickupInstructions)}</div>`
                : ""
            }
          </div>
        </article>
      `;
    })
    .join("");

  if (window.lucide && typeof window.lucide.createIcons === "function") {
    window.lucide.createIcons({ nodes: [claimsContainer] });
  }
}

// ----------------------------------------------------------------------------
// 4. Feature 1: Real-Time Available Food Feed (`onSnapshot`)
// ----------------------------------------------------------------------------

/**
 * Listens in real time to `food_postings` where `status === 'available'`,
 * ordered newest-first (`createdAt` descending).
 */
function startAvailableFoodFeed() {
  if (typeof unsubscribeAvailableFeed === "function") {
    unsubscribeAvailableFeed();
    unsubscribeAvailableFeed = null;
  }

  try {
    const { db } = getFirebaseServices();
    const postingsRef = collection(db, COLLECTION_NAME);

    const availableQuery = query(
      postingsRef,
      where("status", "==", "available"),
      orderBy("createdAt", "desc")
    );

    const handleSnapshot = (snapshot) => {
      const items = [];
      snapshot.forEach((docSnap) => {
        items.push({ id: docSnap.id, ...docSnap.data() });
      });

      // Keep descending createdAt order consistent even on client fallback
      items.sort((a, b) => {
        const aMs = a.createdAt?.toMillis ? a.createdAt.toMillis() : Date.now();
        const bMs = b.createdAt?.toMillis ? b.createdAt.toMillis() : Date.now();
        return bMs - aMs;
      });

      latestAvailableItems = items;
      renderAvailableFeed();
    };

    unsubscribeAvailableFeed = onSnapshot(
      availableQuery,
      handleSnapshot,
      (error) => {
        // Fallback if composite index (status + createdAt) is not yet deployed
        if (error.code === "failed-precondition") {
          console.warn(
            "[FoodBridge NGO] Composite index required for `status` + `createdAt` query. Falling back to client-side sort:",
            error.message
          );
          const fallbackQuery = query(postingsRef, where("status", "==", "available"));
          unsubscribeAvailableFeed = onSnapshot(fallbackQuery, handleSnapshot, (fallbackErr) => {
            console.error("[FoodBridge NGO] Available feed fallback error:", fallbackErr);
            showNgoToast("Feed Connection Error", "Unable to load live food listings.", "error");
          });
          return;
        }

        console.error("[FoodBridge NGO] Available feed listener error:", error);
        showNgoToast("Feed Connection Error", error.message || "Unable to stream food listings.", "error");
      }
    );
  } catch (error) {
    console.error("[FoodBridge NGO] Failed to start available food feed:", error);
    showNgoToast("Feed Initialization Error", error.message, "error");
  }
}

// ----------------------------------------------------------------------------
// 5. Feature 2: Claiming Food Postings (`updateDoc` + Race Condition Guard)
// ----------------------------------------------------------------------------

/**
 * Claims an available surplus posting for the currently logged-in NGO user.
 * Guards against simultaneous claim race conditions.
 *
 * @param {string} postingId
 * @returns {Promise<boolean>}
 */
async function claimFoodPosting(postingId) {
  if (!postingId) return false;

  const btnEl = document.querySelector(`button[data-claim-id="${CSS.escape(postingId)}"]`);
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Claiming...";
  }

  try {
    const { auth, db } = getFirebaseServices();
    const currentUser = auth.currentUser;

    if (!currentUser) {
      throw new Error("AUTH_REQUIRED");
    }

    const postingRef = doc(db, COLLECTION_NAME, postingId);

    // Pre-flight freshness check to catch stale UI clicks before write
    const latestSnap = await getDoc(postingRef);
    if (!latestSnap.exists()) {
      throw new Error("NOT_FOUND");
    }
    const latestData = latestSnap.data();
    if (latestData.status !== "available") {
      throw new Error("ALREADY_CLAIMED");
    }

    const ngoName = await resolveNgoName(currentUser, db);

    // Execute Firestore updateDoc (Firestore Security Rules also enforce status == 'available')
    await updateDoc(postingRef, {
      status: "claimed",
      claimedBy: currentUser.uid,
      claimedByName: ngoName,
      claimedAt: serverTimestamp()
    });

    showNgoToast(
      "Food item successfully claimed! Check your reservations.",
      `Reserved "${latestData.title}" from ${latestData.donorName || "donor"}.`,
      "success"
    );

    return true;
  } catch (error) {
    console.error("[FoodBridge NGO] claimFoodPosting error:", error);

    if (error.message === "AUTH_REQUIRED") {
      showNgoToast("Sign-In Required", "Please sign in with an NGO account to claim food.", "error");
    } else if (
      error.message === "ALREADY_CLAIMED" ||
      error.code === "permission-denied" ||
      error.code === "aborted"
    ) {
      showNgoToast(
        "Item Unavailable",
        "This item has already been claimed.",
        "warning"
      );
    } else if (error.message === "NOT_FOUND") {
      showNgoToast("Item Removed", "This food posting is no longer available.", "warning");
    } else {
      showNgoToast(
        "Claim Failed",
        error.message || "Could not complete claim due to a network or database error.",
        "error"
      );
    }

    if (btnEl && document.body.contains(btnEl)) {
      btnEl.disabled = false;
      btnEl.textContent = "Claim Food";
    }
    return false;
  }
}

// ----------------------------------------------------------------------------
// 6. Feature 3: NGO "My Claims" Reservations Stream
// ----------------------------------------------------------------------------

/**
 * Streams postings claimed by the currently signed-in NGO (`claimedBy === ngoUid`)
 * so volunteers can track pending pickups and completed handoffs.
 *
 * @param {string} ngoUid
 */
function startMyClaimsFeed(ngoUid) {
  if (!ngoUid) return;

  if (typeof unsubscribeMyClaimsFeed === "function") {
    unsubscribeMyClaimsFeed();
    unsubscribeMyClaimsFeed = null;
  }

  try {
    const { db } = getFirebaseServices();
    const postingsRef = collection(db, COLLECTION_NAME);

    const myClaimsQuery = query(
      postingsRef,
      where("claimedBy", "==", ngoUid),
      orderBy("claimedAt", "desc")
    );

    const handleSnapshot = (snapshot) => {
      const claims = [];
      snapshot.forEach((docSnap) => {
        claims.push({ id: docSnap.id, ...docSnap.data() });
      });

      claims.sort((a, b) => {
        const aMs = a.claimedAt?.toMillis ? a.claimedAt.toMillis() : Date.now();
        const bMs = b.claimedAt?.toMillis ? b.claimedAt.toMillis() : Date.now();
        return bMs - aMs;
      });

      renderMyClaimsFeed(claims);
    };

    unsubscribeMyClaimsFeed = onSnapshot(
      myClaimsQuery,
      handleSnapshot,
      (error) => {
        if (error.code === "failed-precondition") {
          console.warn(
            "[FoodBridge NGO] Composite index required for `claimedBy` + `claimedAt`. Falling back to client-side sort:",
            error.message
          );
          const fallbackQuery = query(postingsRef, where("claimedBy", "==", ngoUid));
          unsubscribeMyClaimsFeed = onSnapshot(fallbackQuery, handleSnapshot, (fallbackErr) => {
            console.error("[FoodBridge NGO] My Claims fallback error:", fallbackErr);
          });
          return;
        }
        console.error("[FoodBridge NGO] My Claims stream error:", error);
      }
    );
  } catch (error) {
    console.error("[FoodBridge NGO] Failed to start My Claims feed:", error);
  }
}

function stopNgoFeeds() {
  if (typeof unsubscribeAvailableFeed === "function") {
    unsubscribeAvailableFeed();
    unsubscribeAvailableFeed = null;
  }
  if (typeof unsubscribeMyClaimsFeed === "function") {
    unsubscribeMyClaimsFeed();
    unsubscribeMyClaimsFeed = null;
  }
}

// ----------------------------------------------------------------------------
// 7. Auto-Wire Filters & Auth State Listener
// ----------------------------------------------------------------------------
function initNgoController() {
  const { auth } = getFirebaseServices();

  // Optional category filter buttons in ngo.html
  document.querySelectorAll("[data-ngo-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeCategoryFilter = btn.getAttribute("data-ngo-filter") || "All";
      renderAvailableFeed();
    });
  });

  // Optional search input in ngo.html
  const searchInput = document.getElementById("ngo-search");
  if (searchInput) {
    searchInput.addEventListener("input", (e) => {
      searchTerm = e.target.value;
      renderAvailableFeed();
    });
  }

  // Start public/authenticated available feed and user-specific claims stream
  startAvailableFoodFeed();

  onAuthStateChanged(auth, (user) => {
    if (user) {
      startMyClaimsFeed(user.uid);
    } else {
      if (typeof unsubscribeMyClaimsFeed === "function") {
        unsubscribeMyClaimsFeed();
        unsubscribeMyClaimsFeed = null;
      }
      renderMyClaimsFeed([]);
    }
  });
}

if (window.auth && window.db) {
  initNgoController();
} else {
  window.addEventListener("firebase-ready", initNgoController, { once: true });
}

// ----------------------------------------------------------------------------
// 8. Global Window Exposure & ES Module Exports
// ----------------------------------------------------------------------------
if (typeof window !== "undefined") {
  window.claimFoodPosting = claimFoodPosting;
  window.startAvailableFoodFeed = startAvailableFoodFeed;
  window.startMyClaimsFeed = startMyClaimsFeed;
  window.stopNgoFeeds = stopNgoFeeds;
}

export {
  claimFoodPosting,
  startAvailableFoodFeed,
  startMyClaimsFeed,
  stopNgoFeeds
};
