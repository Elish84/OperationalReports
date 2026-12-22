export const LOCAL_VERSION = "v7.0.5";

const VERSION_URL = "./version.json";

export function loadVersionLabel() {
  const el = document.getElementById("appVersion");
  if (el) el.textContent = LOCAL_VERSION;
}

export async function checkForUpdates() {
  loadVersionLabel();
  try {
    const resp = await fetch(`${VERSION_URL}?t=${Date.now()}`, { cache: "no-store" });
    if (!resp.ok) return;
    const { version: remoteVersion } = await resp.json();

    if (remoteVersion !== LOCAL_VERSION) {
      showUpdateBanner(remoteVersion);
    }
  } catch (e) {
    console.warn("[update] תקלה בבדיקה:", e);
  }
}

function showUpdateBanner(newVer) {
  const banner = document.createElement("div");
  banner.className = "update-modal";
  banner.innerHTML = `
    <strong>גרסה חדשה זמינה: ${newVer}</strong>
    <div style="margin-top: 10px; display: flex; gap: 10px;">
      <button id="updateRefresh">רענן עכשיו</button>
      <button id="updateDismiss">לא עכשיו</button>
    </div>
  `;
  document.body.appendChild(banner);

  document.getElementById("updateRefresh").onclick = () => {
    window.location.reload();
  };
  document.getElementById("updateDismiss").onclick = () => banner.remove();
}
