/**
 * ============================================================================
 * FoodBridge — Donor Dashboard Firestore Data Layer
 * File: js/donor.js
 * ============================================================================
 *
 * Dependencies:
 *   Load AFTER `js/firebase-config.js` (and `js/auth.js`) so `window.auth` and
 *   `window.db` are available:
 *     <script type="module" src="js/firebase-config.js"></script>
 *     <script type="module" src="js/auth.js"></script>
 *     <script type="module" src="js/donor.js"></script>
 *
 * Exposes globally on `window` (and via ES module exports):
 *   - createFoodPosting(formOrData)
 *   - markAsPickedUp(postingId)
 *   - cancelFoodPosting(postingId)
 *   - startDonorPostingsStream(donorUid)
 * ============================================================================
 */

import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  collection,
  addDoc,
  doc,
  getDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  onSnapshot,
  serverTimestamp,
  Timestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

// ----------------------------------------------------------------------------
// 1. Constants & Module State
// ----------------------------------------------------------------------------
const COLLECTION_NAME = "food_postings";
let unsubscribePostingsStream = null;
let cachedDonorName = null;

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
// 2. UI Helpers: Toasts, Escaping & Date Formatting
// ----------------------------------------------------------------------------
function escapeHTML(value) {
  const div = document.createElement("div");
  div.textContent = value == null ? "" : String(value);
  return div.innerHTML;
}

function showDonorToast(title, message, variant = "success") {
  let container = document.getElementById("toast-container");
  if (!container) {
    container = document.createElement("div");
    container.id = "toast-container";
    container.setAttribute("aria-live", "polite");
    container.style.cssText =
      "position:fixed;bottom:20px;right:20px;z-index:9999;display:flex;flex-direction:column;gap:10px;max-width:360px;";
    document.body.appendChild(container);
  }

  const colorMap = {
    success: { dot: "#059669", ring: "#ECFDF5", border: "#A7F3D0" },
    warning: { dot: "#D97706", ring: "#FFFBEB", border: "#FDE68A" },
    error: { dot: "#DC2626", ring: "#FEF2F2", border: "#FECACA" }
  };
  const palette = colorMap[variant] || colorMap.success;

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

function mapFirestoreError(error) {
  const code = error && error.code ? error.code : "";
  if (code === "permission-denied") {
    return "Permission denied by Firestore Security Rules. Verify you are signed in as a Donor.";
  }
  if (code === "unavailable" || code === "network-request-failed") {
    return "Network connection unavailable. Please check your internet and try again.";
  }
  if (code === "not-found") {
    return "That food posting could not be found (it may have already been removed).";
  }
  return error?.message || "A database error occurred. Please try again.";
}

function formatPickupWindow(pickupWindow) {
  if (!pickupWindow) return "Flexible window";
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

function formatTimeRemaining(pickupWindow) {
  let targetMs = null;
  if (pickupWindow && typeof pickupWindow.toDate === "function") {
    targetMs = pickupWindow.toDate().getTime();
  } else if (typeof pickupWindow === "string") {
    const parsed = Date.parse(pickupWindow);
    if (!isNaN(parsed)) targetMs = parsed;
  }
  if (!targetMs) return "Window active";

  const diffMins = Math.round((targetMs - Date.now()) / 60000);
  if (diffMins <= 0) return "Window closing";
  const hrs = Math.floor(diffMins / 60);
  const mins = diffMins % 60;
  return hrs > 0 ? `${hrs}h ${mins}m left` : `${mins}m left`;
}

async function resolveDonorName(user, db) {
  if (cachedDonorName) return cachedDonorName;

  const domName = document.getElementById("profile-store-name")?.textContent?.trim();
  try {
    const userSnap = await getDoc(doc(db, "users", user.uid));
    if (userSnap.exists()) {
      const data = userSnap.data();
      cachedDonorName = data.businessName || data.fullName || user.displayName || domName || "Verified Donor";
      return cachedDonorName;
    }
  } catch (err) {
    console.warn("[FoodBridge Donor] Could not load donor profile from Firestore:", err);
  }

  cachedDonorName = user.displayName || domName || user.email || "Verified Donor";
  return cachedDonorName;
}

// ----------------------------------------------------------------------------
// 3. DOM Card Builder & Real-Time UI Renderer
// ----------------------------------------------------------------------------
function getStatusConfig(status) {
  switch (status) {
    case "claimed":
      return {
        badgeClass: "status-badge badge-claimed bg-amber-100 text-amber-800 border-amber-200",
        label: "Claimed - Awaiting Pickup",
        cardBorder: "border-amber-200/80"
      };
    case "picked_up":
      return {
        badgeClass: "status-badge badge-completed bg-sky-100 text-sky-800 border-sky-200",
        label: "Picked Up",
        cardBorder: "border-slate-200 opacity-90"
      };
    case "available":
    default:
      return {
        badgeClass: "status-badge badge-available bg-emerald-100 text-emerald-800 border-emerald-200",
        label: "Available",
        cardBorder: "border-emerald-100"
      };
  }
}

function buildPostingCardHTML(id, item) {
  const statusInfo = getStatusConfig(item.status);
  const isAvailable = item.status === "available";
  const isClaimed = item.status === "claimed";
  const isPickedUp = item.status === "picked_up";

  const cutoffLabel = formatPickupWindow(item.pickupWindow);
  const countdownText = isPickedUp ? "Completed" : formatTimeRemaining(item.pickupWindow);

  let actionMarkup = "";
  if (isClaimed || isAvailable) {
    actionMarkup = `
      <div class="mt-4 pt-3 border-t border-slate-100 flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-action="pickup"
          data-id="${escapeHTML(id)}"
          class="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-3.5 py-2.5 text-xs font-bold text-white shadow-sm transition hover:bg-emerald-700 active:scale-[0.98]"
        >
          <span>Mark as Picked Up</span>
        </button>
        ${
          isAvailable
            ? `
              <button
                type="button"
                data-action="cancel"
                data-id="${escapeHTML(id)}"
                class="inline-flex items-center justify-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50/80 px-3.5 py-2.5 text-xs font-bold text-rose-700 transition hover:bg-rose-100"
              >
                <span>Cancel Listing</span>
              </button>
            `
            : ""
        }
      </div>
    `;
  } else {
    actionMarkup = `
      <div class="mt-4 pt-3 border-t border-slate-100">
        <button
          type="button"
          disabled
          class="w-full cursor-not-allowed inline-flex items-center justify-center gap-2 rounded-xl bg-slate-100 px-4 py-2.5 text-xs font-bold text-slate-500"
        >
          <span>Handoff Complete</span>
        </button>
      </div>
    `;
  }

  return `
    <article
      data-posting-id="${escapeHTML(id)}"
      class="custom-card flex flex-col justify-between rounded-2xl border ${statusInfo.cardBorder} bg-white p-5 shadow-card transition duration-200"
    >
      <div>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="inline-flex items-center rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-bold text-slate-700">
            ${escapeHTML(item.category || "Other")}
          </span>
          <span data-role="status-badge" class="${statusInfo.badgeClass}">
            ${escapeHTML(statusInfo.label)}
          </span>
        </div>

        <h3 class="mt-3 font-display text-base font-bold text-slate-900 leading-snug">
          ${escapeHTML(item.title)}
        </h3>

        <div class="mt-3 flex flex-wrap items-center gap-3 text-xs text-slate-600">
          <span class="font-semibold text-slate-800">Qty: ${escapeHTML(item.quantity)}</span>
          <span class="font-medium text-amber-700">${escapeHTML(countdownText)}</span>
        </div>

        <p class="mt-1.5 text-[11px] text-slate-400">
          Pickup Cutoff: ${escapeHTML(cutoffLabel)}
        </p>

        ${
          item.claimedByName
            ? `
              <div class="mt-3.5 rounded-xl border border-amber-100 bg-amber-50/70 p-3 text-xs">
                <p class="font-semibold text-amber-950">Claimed by: ${escapeHTML(item.claimedByName)}</p>
              </div>
            `
            : `
              <div class="mt-3.5 rounded-xl bg-slate-50 p-3 text-xs text-slate-600">
                <span class="font-semibold text-slate-700">Notes:</span>
                ${escapeHTML(item.pickupInstructions || "Standard pickup at donor location.")}
              </div>
            `
        }
      </div>

      ${actionMarkup}
    </article>
  `;
}

function renderDonorPostingsList(postings) {
  const grid = document.getElementById("active-postings-grid");
  const emptyState = document.getElementById("active-empty-state");
  const activeStatEl = document.getElementById("stat-active-count");
  const breakdownEl = document.getElementById("stat-active-breakdown");

  const activeCount = postings.filter((p) => p.status !== "picked_up").length;
  const availCount = postings.filter((p) => p.status === "available").length;
  const claimedCount = postings.filter((p) => p.status === "claimed").length;

  if (activeStatEl) activeStatEl.textContent = String(activeCount);
  if (breakdownEl) {
    breakdownEl.textContent = `${availCount} available • ${claimedCount} awaiting pickup`;
  }

  if (!grid) return;

  grid.innerHTML = "";
  if (postings.length === 0) {
    if (emptyState) emptyState.classList.remove("hidden");
    return;
  }

  if (emptyState) emptyState.classList.add("hidden");
  grid.innerHTML = postings.map((p) => buildPostingCardHTML(p.id, p)).join("");

  if (window.lucide && typeof window.lucide.createIcons === "function") {
    window.lucide.createIcons({ nodes: [grid] });
  }
}

// ----------------------------------------------------------------------------
// 4. Feature 1: Create Food Posting (`addDoc`)
// ----------------------------------------------------------------------------

/**
 * Extracts fields from `donor.html` form or accepts an explicit payload object,
 * saves a new document to Firestore `food_postings`, resets the form, and
 * prepends the card into the active listings grid.
 *
 * @param {SubmitEvent | Object} [formOrData]
 * @returns {Promise<string | null>} Newly created Firestore document ID
 */
async function createFoodPosting(formOrData) {
  if (formOrData && typeof formOrData.preventDefault === "function") {
    formOrData.preventDefault();
  }

  try {
    const { auth, db } = getFirebaseServices();
    const currentUser = auth.currentUser;

    if (!currentUser) {
      throw new Error("You must be signed in as a donor to publish surplus food.");
    }

    // Read either passed data object or DOM form fields from donor.html
    const isCustomObj =
      formOrData &&
      typeof formOrData === "object" &&
      !(formOrData instanceof Event) &&
      typeof formOrData.title === "string";

    let title, category, quantity, pickupInstructions, pickupWindowValue;

    if (isCustomObj) {
      title = formOrData.title.trim();
      category = formOrData.category || "Other";
      quantity = String(formOrData.quantity || "").trim();
      pickupInstructions = String(formOrData.pickupInstructions || "").trim();
      pickupWindowValue = formOrData.pickupWindow || "";
    } else {
      title = document.getElementById("food-title")?.value.trim() || "";
      category = document.getElementById("food-category")?.value || "Other";
      const qtyNum = document.getElementById("food-qty")?.value.trim() || "";
      const qtyUnit = document.getElementById("food-unit")?.value || "";
      quantity = qtyUnit ? `${qtyNum} ${qtyUnit}`.trim() : qtyNum;
      pickupInstructions = document.getElementById("pickup-notes")?.value.trim() || "";

      const dateVal = document.getElementById("pickup-date")?.value || "";
      const timeVal = document.getElementById("pickup-time")?.value || "";
      if (dateVal && timeVal) {
        const parsedDate = new Date(`${dateVal}T${timeVal}`);
        pickupWindowValue = isNaN(parsedDate.getTime())
          ? `${dateVal} ${timeVal}`
          : Timestamp.fromDate(parsedDate);
      } else {
        pickupWindowValue = "Today";
      }
    }

    if (!title || !quantity) {
      throw new Error("Please provide both a food item title and quantity.");
    }

    const donorName = await resolveDonorName(currentUser, db);

    const payload = {
      donorId: currentUser.uid,
      donorName,
      title,
      category,
      quantity,
      pickupInstructions: pickupInstructions || "Pick up at main entrance.",
      pickupWindow: pickupWindowValue,
      status: "available",
      createdAt: serverTimestamp()
    };

    const docRef = await addDoc(collection(db, COLLECTION_NAME), payload);

    // Reset form in donor.html
    const formEl = document.getElementById("post-food-form");
    if (formEl) formEl.reset();

    // Prepend card immediately if not yet inserted by onSnapshot
    const grid = document.getElementById("active-postings-grid");
    if (grid && !grid.querySelector(`[data-posting-id="${docRef.id}"]`)) {
      document.getElementById("active-empty-state")?.classList.add("hidden");
      grid.insertAdjacentHTML(
        "afterbegin",
        buildPostingCardHTML(docRef.id, { ...payload, createdAt: new Date() })
      );
    }

    showDonorToast(
      "Food posting published successfully!",
      `"${title}" (${quantity}) is now visible to local NGOs.`
    );

    return docRef.id;
  } catch (error) {
    console.error("[FoodBridge Donor] createFoodPosting failed:", error);
    showDonorToast("Failed to Publish Posting", mapFirestoreError(error), "error");
    return null;
  }
}

// ----------------------------------------------------------------------------
// 5. Feature 2: Update Posting Status to "Picked Up" (`updateDoc`)
// ----------------------------------------------------------------------------

/**
 * Transitions a `food_postings` document's `status` to `'picked_up'` and
 * updates the card's UI badge and action buttons dynamically.
 *
 * @param {string} postingId
 * @returns {Promise<boolean>}
 */
async function markAsPickedUp(postingId) {
  if (!postingId) return false;

  try {
    const { auth, db } = getFirebaseServices();
    if (!auth.currentUser) {
      throw new Error("Authentication required to update posting status.");
    }

    const postingRef = doc(db, COLLECTION_NAME, postingId);
    await updateDoc(postingRef, {
      status: "picked_up",
      pickedUpAt: serverTimestamp()
    });

    // Immediate optimistic DOM update on the matching card
    const cardEl = document.querySelector(`[data-posting-id="${CSS.escape(postingId)}"]`);
    if (cardEl) {
      const badgeEl = cardEl.querySelector('[data-role="status-badge"]');
      if (badgeEl) {
        badgeEl.className = "status-badge badge-completed bg-sky-100 text-sky-800 border-sky-200";
        badgeEl.textContent = "Picked Up";
      }
      cardEl.querySelectorAll('button[data-action="pickup"], button[data-action="cancel"]').forEach((btn) => {
        btn.disabled = true;
        btn.textContent = "Handoff Complete";
        btn.className =
          "w-full cursor-not-allowed inline-flex items-center justify-center rounded-xl bg-slate-100 px-4 py-2.5 text-xs font-bold text-slate-500";
      });
    }

    showDonorToast("Marked as Picked Up", "Donation status updated to Picked Up.");
    return true;
  } catch (error) {
    console.error("[FoodBridge Donor] markAsPickedUp failed:", error);
    showDonorToast("Update Failed", mapFirestoreError(error), "error");
    return false;
  }
}

/**
 * Optional helper to cancel/delete an unclaimed posting from Firestore.
 *
 * @param {string} postingId
 * @returns {Promise<boolean>}
 */
async function cancelFoodPosting(postingId) {
  if (!postingId) return false;

  try {
    const { auth, db } = getFirebaseServices();
    if (!auth.currentUser) {
      throw new Error("Authentication required to cancel a posting.");
    }

    await deleteDoc(doc(db, COLLECTION_NAME, postingId));
    showDonorToast("Listing Cancelled", "The food posting has been removed.", "warning");
    return true;
  } catch (error) {
    console.error("[FoodBridge Donor] cancelFoodPosting failed:", error);
    showDonorToast("Cancellation Failed", mapFirestoreError(error), "error");
    return false;
  }
}

// ----------------------------------------------------------------------------
// 6. Feature 3: Real-Time Active Postings Stream (`onSnapshot` + `where`)
// ----------------------------------------------------------------------------

/**
 * Subscribes to live changes on `food_postings` for the given donor UID,
 * ordered newest-first (`createdAt` descending).
 *
 * @param {string} donorUid
 */
function startDonorPostingsStream(donorUid) {
  if (!donorUid) return;

  if (typeof unsubscribePostingsStream === "function") {
    unsubscribePostingsStream();
    unsubscribePostingsStream = null;
  }

  try {
    const { db } = getFirebaseServices();
    const postingsRef = collection(db, COLLECTION_NAME);

    const orderedQuery = query(
      postingsRef,
      where("donorId", "==", donorUid),
      orderBy("createdAt", "desc")
    );

    const handleSnapshot = (snapshot) => {
      const items = [];
      snapshot.forEach((docSnap) => {
        items.push({ id: docSnap.id, ...docSnap.data() });
      });

      // Ensure descending order even for client-side fallback
      items.sort((a, b) => {
        const aMs = a.createdAt?.toMillis ? a.createdAt.toMillis() : Date.now();
        const bMs = b.createdAt?.toMillis ? b.createdAt.toMillis() : Date.now();
        return bMs - aMs;
      });

      renderDonorPostingsList(items);
    };

    unsubscribePostingsStream = onSnapshot(
      orderedQuery,
      handleSnapshot,
      (error) => {
        // Graceful fallback if composite index (donorId + createdAt) is not yet built
        if (error.code === "failed-precondition") {
          console.warn(
            "[FoodBridge Donor] Firestore composite index required for server-side sorting. Falling back to client-side sort:",
            error.message
          );
          const fallbackQuery = query(postingsRef, where("donorId", "==", donorUid));
          unsubscribePostingsStream = onSnapshot(fallbackQuery, handleSnapshot, (fallbackErr) => {
            console.error("[FoodBridge Donor] Fallback stream error:", fallbackErr);
            showDonorToast("Live Feed Error", mapFirestoreError(fallbackErr), "error");
          });
          return;
        }

        console.error("[FoodBridge Donor] Real-time postings stream error:", error);
        showDonorToast("Live Feed Error", mapFirestoreError(error), "error");
      }
    );
  } catch (error) {
    console.error("[FoodBridge Donor] Failed to attach onSnapshot listener:", error);
    showDonorToast("Stream Error", mapFirestoreError(error), "error");
  }
}

// ----------------------------------------------------------------------------
// 7. Auto-Wire DOM Events & Auth Listener
// ----------------------------------------------------------------------------
function initDonorController() {
  const { auth } = getFirebaseServices();

  // Bind form submit if donor.html form exists
  const formEl = document.getElementById("post-food-form");
  if (formEl && !formEl.dataset.donorBound) {
    formEl.dataset.donorBound = "true";
    formEl.addEventListener("submit", createFoodPosting);
  }

  // Bind delegated card action clicks ("Mark as Picked Up" / "Cancel Listing")
  const gridEl = document.getElementById("active-postings-grid");
  if (gridEl && !gridEl.dataset.donorBound) {
    gridEl.dataset.donorBound = "true";
    gridEl.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-action]");
      if (!btn) return;
      const postingId = btn.dataset.id;
      if (btn.dataset.action === "pickup") {
        markAsPickedUp(postingId);
      } else if (btn.dataset.action === "cancel") {
        cancelFoodPosting(postingId);
      }
    });
  }

  // Start real-time stream whenever authenticated donor state resolves
  onAuthStateChanged(auth, (user) => {
    if (user) {
      startDonorPostingsStream(user.uid);
    } else if (typeof unsubscribePostingsStream === "function") {
      unsubscribePostingsStream();
      unsubscribePostingsStream = null;
    }
  });
}

if (window.auth && window.db) {
  initDonorController();
} else {
  window.addEventListener("firebase-ready", initDonorController, { once: true });
}

// ----------------------------------------------------------------------------
// 8. Global Window Exposure & ES Module Exports
// ----------------------------------------------------------------------------
if (typeof window !== "undefined") {
  window.createFoodPosting = createFoodPosting;
  window.markAsPickedUp = markAsPickedUp;
  window.cancelFoodPosting = cancelFoodPosting;
  window.startDonorPostingsStream = startDonorPostingsStream;
}

export {
  createFoodPosting,
  markAsPickedUp,
  cancelFoodPosting,
  startDonorPostingsStream
};
