// Mise à jour de l'APK : au lancement, compare la version installée à la dernière release GitHub.
// Si une version plus récente existe, propose de la télécharger puis ouvre l'installeur Android.
// Uniquement dans l'application Android (pas dans la PWA, qui se met à jour seule).
import { h, icon } from './ui.js';

const RELEASES_API = 'https://api.github.com/repos/Spacer3154/WestGo/releases/latest';

const parse = (v) => String(v || '').replace(/^v/, '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
export function isNewer(remote, local) {
  const a = parse(remote);
  const b = parse(local);
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
}

export async function checkForUpdate() {
  const cap = globalThis.Capacitor;
  if (!cap?.isNativePlatform?.()) return;
  const Updater = cap.Plugins?.Updater || cap.registerPlugin?.('Updater');
  if (!Updater) return;
  let info;
  let release;
  try {
    info = await Updater.info();
    const res = await fetch(RELEASES_API, { headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) return;
    release = await res.json();
  } catch {
    return; // hors-ligne ou API indisponible : on réessaiera au prochain lancement
  }
  const asset = (release.assets || []).find((a) => a.name?.endsWith('.apk'));
  if (!asset || release.draft || release.prerelease || !isNewer(release.tag_name, info.versionName)) return;
  showDialog(Updater, info, release, asset);
}

function showDialog(Updater, info, release, asset) {
  const status = h('p.small.muted', `Version installée : ${info.versionName} · Taille : ${(asset.size / 1048576).toFixed(1).replace('.', ',')} Mo`);
  const bar = h('div.upd-bar', { hidden: true }, h('span'));
  const go = h('button.btn', { type: 'button' }, icon('download', { size: 18 }), 'Mettre à jour');
  const later = h('button.btn.btn-ghost', { type: 'button' }, 'Plus tard');
  const notes = (release.body || '').trim().split('\n').slice(0, 6).join('\n');
  const dlg = h('div.upd', { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'upd-title' },
    h('div.upd-card',
      h('h2', { id: 'upd-title' }, `WestGo ${release.tag_name} est disponible`),
      notes ? h('p.upd-notes', notes) : null,
      status, bar,
      h('div.actions-row', go, later)));
  document.body.append(dlg);
  go.focus();
  later.onclick = () => dlg.remove();

  let listener = null;
  go.onclick = async () => {
    go.disabled = true;
    later.disabled = true;
    bar.hidden = false;
    status.textContent = 'Téléchargement…';
    listener = await Updater.addListener('progress', ({ percent }) => {
      bar.firstChild.style.width = `${percent}%`;
      status.textContent = `Téléchargement… ${percent} %`;
    });
    try {
      let r = await Updater.downloadAndInstall({ url: asset.browser_download_url });
      if (r?.needsPermission) {
        status.textContent = 'Autorisez WestGo à installer des applications, puis revenez ici.';
        await Updater.openInstallSettings();
        // au retour dans l'app, on relance l'installation
        const onVisible = async () => {
          if (document.visibilityState !== 'visible') return;
          document.removeEventListener('visibilitychange', onVisible);
          r = await Updater.installDownloaded().catch(() => null);
          status.textContent = r?.needsPermission ? 'Autorisation manquante : réessayez.' : 'Confirmez l\'installation dans la fenêtre Android.';
          go.disabled = false;
          later.disabled = false;
          go.onclick = () => Updater.installDownloaded();
        };
        document.addEventListener('visibilitychange', onVisible);
      } else {
        status.textContent = 'Confirmez l\'installation dans la fenêtre Android.';
        later.disabled = false;
        later.textContent = 'Fermer';
      }
    } catch (e) {
      status.textContent = e?.message || 'Téléchargement impossible.';
      go.disabled = false;
      later.disabled = false;
    } finally {
      listener?.remove?.();
    }
  };
}
