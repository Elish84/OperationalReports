// public/js/auth.js
import { auth } from "./firebase-init.js";
import {
  signInAnonymously,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/9.22.2/firebase-auth.js";

// Resolves once Firebase has finished restoring the persisted session
// (IndexedDB/localStorage). Until then auth.currentUser is ALWAYS null, even for a
// logged-in user - which used to make ensureAnon() sign in anonymously and
// silently replace the real user (the "disconnected on every page change" bug).
let authReadyPromise = null;
export function waitForAuthReady() {
  if (!authReadyPromise) {
    authReadyPromise = new Promise((resolve) => {
      const unsub = onAuthStateChanged(auth, (u) => {
        unsub();
        resolve(u);
      });
    });
  }
  return authReadyPromise;
}

export async function ensureAnon() {
  await waitForAuthReady();
  if (auth.currentUser) return auth.currentUser;
  const cred = await signInAnonymously(auth);
  return cred.user;
}

export async function loginEmailPassword(email, password) {
  const cred = await signInWithEmailAndPassword(auth, email, password);
  return cred.user;
}

export async function logout() {
  await signOut(auth);
}

export function watchAuth(cb) {
  return onAuthStateChanged(auth, cb);
}

// Global Auth UI logic
export function initGlobalAuthUI(requireAuthForAccess = false) {
  if (window.__globalAuthUIInit) return;
  window.__globalAuthUIInit = true;

  let modal = null;

  function closeModal() {
    // The modal (and its password field) only exists in the DOM while it is shown.
    // A permanent hidden password field made Chrome autofill the user's e-mail into
    // the last visible text input of the report form ("improvement point #3").
    if (modal) { modal.remove(); modal = null; }
  }

  function openModal() {
    if (modal) return;
    modal = document.createElement('div');
    modal.id = 'globalAuthModal';
    modal.style.cssText = 'position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.8); z-index:9999; display:flex; align-items:center; justify-content:center; backdrop-filter:blur(4px);';
    modal.innerHTML = `
    <form class="card" id="globalAuthForm" style="width:90%; max-width:400px; padding:24px;">
      <h3 style="margin-top:0;">התחברות מנהל 🔒</h3>
      <div class="small" style="margin-bottom:15px;">גישה מתקדמת (דשבורד, רשומות, וינשוף) דורשת הזדהות.</div>

      <label>אימייל</label>
      <input id="globalAuthEmail" type="email" autocomplete="username" placeholder="name@example.com" style="width:100%; margin-bottom:10px; border:1px solid rgba(255,255,255,0.1); background:rgba(255,255,255,0.05); color:#fff; padding:10px; border-radius:8px;" />

      <label>סיסמה</label>
      <input id="globalAuthPass" type="password" autocomplete="current-password" placeholder="••••••••" style="width:100%; margin-bottom:15px; border:1px solid rgba(255,255,255,0.1); background:rgba(255,255,255,0.05); color:#fff; padding:10px; border-radius:8px;" />

      <div class="actions">
        <button type="submit" class="primary" id="globalDoLoginBtn" style="flex:1;">התחברות</button>
        <button type="button" id="globalCancelLoginBtn" style="flex:1;">ביטול</button>
      </div>
      <div class="small" id="globalLoginErr" style="color:#ff6b6b; margin-top:10px; text-align:center;"></div>
    </form>`;
    document.body.appendChild(modal);

    const form = modal.querySelector('#globalAuthForm');
    const emailIn = modal.querySelector('#globalAuthEmail');
    const passIn = modal.querySelector('#globalAuthPass');
    const cancelBtn = modal.querySelector('#globalCancelLoginBtn');
    const errDiv = modal.querySelector('#globalLoginErr');

    // Cancel logic (redirect if auth is strictly required for this page)
    cancelBtn.addEventListener('click', () => {
      closeModal();
      if (requireAuthForAccess && !(auth.currentUser && !auth.currentUser.isAnonymous)) {
        window.location.href = 'index.html';
      }
    });

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      errDiv.textContent = 'מתחבר...';
      try {
        await loginEmailPassword(emailIn.value.trim(), passIn.value);
        closeModal();
      } catch (e) {
        errDiv.textContent = 'שגיאת התחברות. ודא פרטים מורשים.';
      }
    });
  }

  // Export function to trigger it
  window.showLoginModal = openModal;

  // Bind to generic header login/logout buttons
  const headerLoginBtn = document.getElementById('loginBtn');
  const headerLogoutBtn = document.getElementById('logoutBtn');

  if (headerLoginBtn) {
    headerLoginBtn.addEventListener('click', () => openModal());
  }

  if (headerLogoutBtn) {
    headerLogoutBtn.addEventListener('click', async () => {
      await logout();
      if (requireAuthForAccess) {
        window.location.href = 'index.html';
      }
    });
  }

  // Manage UI state based on auth changes
  watchAuth(u => {
    // We treat Anonymous users as "Not Logged In" for the UI purpose
    const isRealUser = u && !u.isAnonymous;

    if (headerLoginBtn) headerLoginBtn.classList.toggle('hidden', isRealUser);
    if (headerLogoutBtn) headerLogoutBtn.classList.toggle('hidden', !isRealUser);

    // Check all possible admin tabs across pages
    const adminTabs = document.querySelectorAll('#adminTabBtn');
    adminTabs.forEach(tab => tab.classList.toggle('hidden', !isRealUser));

    if (isRealUser) {
      closeModal();
    } else if (requireAuthForAccess) {
      openModal();
    }
  });
}
