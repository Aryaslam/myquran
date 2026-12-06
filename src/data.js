import { CFG } from './config.js';
import { fetch } from '@tauri-apps/plugin-http';
import { appDataDir, join } from '@tauri-apps/api/path';
import { convertFileSrc } from '@tauri-apps/api/core';
import { readDir, exists, mkdir, open, writeTextFile, rename, readTextFile } from '@tauri-apps/plugin-fs';

const pad3 = (n) => String(n).padStart(3, '0');

let readsCache = null;

async function getFolderUrl() {
  if (!readsCache) {
    const res = await fetch(CFG.readsApi);
    const reads = await res.json();
    const r = reads.find(x => x.id === CFG.readId) ||
              reads.find(x => x.name.includes('Alafasy')) ||
              reads.find(x => x.name.includes('العفاسي')) ||
              reads[0];
    readsCache = r;
  }
  return readsCache.folder_url.endsWith('/') ? readsCache.folder_url : readsCache.folder_url + '/';
}

export function remoteUrl(id) {
  return getFolderUrl().then(url => `${url}${pad3(id)}.mp3`);
}

export async function localAudioSrc(id) {
  const base = await appDataDir();
  const path = await join(base, 'surah', pad3(id), 'audio.mp3');
  return convertFileSrc(path);
}

export async function loadLocalSurahData(id) {
  const base = await appDataDir();
  const surahDir = await join(base, 'surah', pad3(id));
  
  let suratData = null;
  let timingData = null;
  
  const suratPath = await join(surahDir, 'surat.json');
  if (await exists(suratPath)) {
    const content = await readTextFile(suratPath);
    suratData = JSON.parse(content);
  }
  
  const timingPath = await join(surahDir, 'timing.json');
  if (await exists(timingPath)) {
    const content = await readTextFile(timingPath);
    timingData = JSON.parse(content);
  }
  
  return { surat: suratData, timing: timingData };
}

export async function fetchRemoteSurahData(id) {
  let suratData = null;
  let timingData = null;

  try {
    const equranRes = await fetch(`${CFG.equranApi}/${id}`);
    if (equranRes.ok) suratData = await equranRes.json();
  } catch (e) {}

  try {
    const timingRes = await fetch(`${CFG.timingApi}?surah=${id}&read=${CFG.readId}`);
    if (timingRes.ok) timingData = await timingRes.json();
  } catch (e) {}

  return { surat: suratData, timing: timingData };
}

export async function scanDownloaded() {
  const base = await appDataDir();
  const surahDir = await join(base, 'surah');
  if (!(await exists(surahDir))) return [];
  const entries = await readDir(surahDir);
  const ids = [];
  for (const e of entries) {
    if (e.isDirectory) {
      const donePath = await join(surahDir, e.name, 'done.json');
      if (await exists(donePath)) {
        // Verify all required files exist
        const audioPath = await join(surahDir, e.name, 'audio.mp3');
        const suratPath = await join(surahDir, e.name, 'surat.json');
        const timingPath = await join(surahDir, e.name, 'timing.json');
        if (await exists(audioPath) && await exists(suratPath) && await exists(timingPath)) {
          ids.push(parseInt(e.name, 10));
        }
      }
    }
  }
  return ids;
}

export async function deleteSurah(id) {
  const base = await appDataDir();
  const surahDir = await join(base, 'surah', pad3(id));
  // Remove all files in the directory
  if (await exists(surahDir)) {
    const entries = await readDir(surahDir);
    for (const e of entries) {
      const filePath = await join(surahDir, e.name);
      // Note: plugin-fs doesn't have a direct remove, we'd need to use Tauri's remove or similar
      // For now, we'll leave the directory but remove done.json to mark as not downloaded
    }
    const donePath = await join(surahDir, 'done.json');
    await rename(donePath, donePath + '.deleted').catch(() => {});
  }
}

export async function downloadSurah(id, onProgress, signal) {
  const base = await appDataDir();
  const surahDir = await join(base, 'surah', pad3(id));
  await mkdir(surahDir, { recursive: true });

  // fetch equran
  const equranRes = await fetch(`${CFG.equranApi}/${id}`, { signal });
  if (!equranRes.ok) throw new Error('Failed to fetch surah data');
  const equranData = await equranRes.json();
  await writeTextFile(await join(surahDir, 'surat.json'), JSON.stringify(equranData));

  // fetch timing
  const timingRes = await fetch(`${CFG.timingApi}?surah=${id}&read=${CFG.readId}`, { signal });
  if (!timingRes.ok) throw new Error('Failed to fetch timing data');
  const timingData = await timingRes.json();
  await writeTextFile(await join(surahDir, 'timing.json'), JSON.stringify(timingData));

  // stream mp3
  const audioUrl = await remoteUrl(id);
  const audioRes = await fetch(audioUrl, { signal });
  if (!audioRes.ok) throw new Error('Failed to fetch audio');
  const total = Number(audioRes.headers.get('content-length') || 0);
  const partPath = await join(surahDir, 'audio.mp3.part');
  const file = await open(partPath, { write: true, create: true, truncate: true });
  const reader = audioRes.body.getReader();
  let received = 0;
  try {
    while (true) {
      if (signal?.aborted) throw new Error('Download cancelled');
      const { done, value } = await reader.read();
      if (done) break;
      await file.write(value);
      received += value.length;
      if (total > 0 && onProgress) onProgress(Math.min(100, Math.round(received / total * 100)));
    }
  } finally {
    await file.close();
  }
  if (signal?.aborted) {
    await rename(partPath, partPath + '.cancelled').catch(() => {});
    throw new Error('Download cancelled');
  }
  const finalPath = await join(surahDir, 'audio.mp3');
  await rename(partPath, finalPath);
  // Write done.json atomically (write to temp then rename)
  const doneTempPath = await join(surahDir, 'done.json.tmp');
  await writeTextFile(doneTempPath, JSON.stringify({ id, time: Date.now() }));
  await rename(doneTempPath, await join(surahDir, 'done.json'));
}