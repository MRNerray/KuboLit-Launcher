'use strict';

/**
 * Оркестратор запуска: выбор версии (в т.ч. с мод-загрузчиком), подготовка библиотек,
 * ресурсов, Java и старт процесса игры.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const {
  fetchManifest,
  resolveVersion,
  resolveLibraries,
  ensureAssets,
  extractNatives,
  ensureLoggingConfig,
  buildLaunchArgs,
} = require('./minecraft');
const { installLoader, listLoaders, LOADER_LABELS } = require('./loaders');
const { ensureJava } = require('./java');
const { downloadAll } = require('./net');
const { readInstance, touchPlayed } = require('./instances');

class Launcher extends EventEmitter {
  constructor({ store, appVersion }) {
    super();
    this.store = store;
    this.appVersion = appVersion;
    this.preparing = false;
    this.gameProcess = null;
  }

  get isRunning() {
    return Boolean(this.gameProcess);
  }

  emitProgress(stage, detail, percent, indeterminate = false) {
    this.emit('progress', { stage, detail, percent, indeterminate });
  }

  /**
   * Запуск инстанса. Общие версии, библиотеки, ресурсы и Java — в базовой папке (settings.gameDir),
   * папка игры (моды, миры, настройки) — в <gameDir>/instances/<instanceId>/.minecraft.
   * @param {{instanceId: string, account: object}} options
   */
  async launch({ instanceId, account }) {
    if (this.preparing) throw new Error('Запуск уже выполняется');
    if (this.gameProcess) throw new Error('Игра уже запущена');
    if (!account || !account.name) throw new Error('Сначала войдите в аккаунт');

    this.preparing = true;
    const settings = this.store.getSettings();
    const sharedDir = settings.gameDir;
    const log = (message) => this.emit('log', String(message));

    try {
      const inst = await readInstance(sharedDir, instanceId);
      if (!inst) throw new Error('Инстанс не найден');
      const gameDir = inst.gameDir;
      const versionId = inst.mcVersion;
      const loader = inst.loader || 'vanilla';
      const loaderVersion = inst.loaderVersion || '';
      const memoryMb = inst.memoryMb || settings.memoryMb;
      const javaPath = inst.javaPath || settings.javaPath;
      await fsp.mkdir(sharedDir, { recursive: true });
      await fsp.mkdir(gameDir, { recursive: true });

      this.emitProgress('manifest', 'Проверяю версию…', 0);
      const manifest = await fetchManifest(sharedDir);
      const mcEntry = manifest.versions.find((v) => v.id === versionId);
      if (!mcEntry) throw new Error(`Версия «${versionId}» не найдена в списке`);

      // Базовая версия нужна и загрузчику, и для определения требуемой Java
      this.emitProgress('version', `Загрузка описания ${versionId}…`, 0, true);
      const vanillaJson = await resolveVersion(sharedDir, versionId, manifest);

      let launchVersionId = versionId;
      if (loader && loader !== 'vanilla') {
        const label = LOADER_LABELS[loader] || loader;
        let lv = String(loaderVersion || '').trim();
        if (!lv) {
          const available = await listLoaders(versionId);
          const first = (available[loader] || [])[0];
          if (!first) throw new Error(`Для версии ${versionId} нет доступных версий ${label}`);
          lv = first.version;
        }

        const javaMajorForInstaller = (vanillaJson.javaVersion && Number(vanillaJson.javaVersion.majorVersion)) || 8;
        let lastEmit = 0;
        const onInstallerProgress = (text) => {
          const now = Date.now();
          if (now - lastEmit < 400) return;
          lastEmit = now;
          const line = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 100);
          this.emitProgress('loader', `${label} ${lv}${line ? ` · ${line}` : ''}`, null, true);
        };

        this.emitProgress('loader', `Подготовка ${label} ${lv}…`, null, true);
        launchVersionId = await installLoader({
          gameDir: sharedDir,
          mcVersion: versionId,
          loader,
          loaderVersion: lv,
          javaMajor: javaMajorForInstaller,
          log,
          onProgress: onInstallerProgress,
        });
        this.emitProgress('loader', `${label} ${lv} готов`, null, true);
      }

      this.emitProgress('version', `Подготовка ${launchVersionId}…`, 0, true);
      const versionJson = await resolveVersion(sharedDir, launchVersionId, manifest);

      this.emitProgress('libraries', 'Подготовка библиотек…', 0);
      // Патч Ely.by нужен только для Ely.by и офлайн-аккаунтов; Microsoft-аккаунт идёт в ванильный authlib
      const useElyPatch = account.type !== 'msa';
      const libs = await resolveLibraries(sharedDir, versionJson, { useElyPatch, log });
      await downloadAll(libs.downloads, {
        concurrency: 8,
        onProgress: (p) => {
          const percent = p.total > 0 ? (p.done / p.total) * 100 : 100;
          this.emitProgress('libraries', `Библиотеки · ${p.filesDone} из ${p.filesTotal}`, percent);
        },
      });

      this.emitProgress('assets', 'Проверка ресурсов…', 0);
      const assets = await ensureAssets(sharedDir, versionJson, {
        onProgress: (p) => {
          const percent = p.total > 0 ? (p.done / p.total) * 100 : 100;
          this.emitProgress('assets', `Ресурсы · ${p.filesDone} из ${p.filesTotal}`, percent);
        },
      });

      this.emitProgress('natives', 'Распаковка natives…', 100);
      const nativesDir = await extractNatives(sharedDir, launchVersionId, libs.nativesJars);

      const extraJvmArgs = [...libs.extraJvmArgs];
      try {
        const logArg = await ensureLoggingConfig(sharedDir, versionJson);
        if (logArg) extraJvmArgs.unshift(logArg);
      } catch (err) {
        log('Не удалось загрузить конфигурацию логирования: ' + err.message);
      }

      const javaMajor = (versionJson.javaVersion && Number(versionJson.javaVersion.majorVersion)) || 8;
      this.emitProgress('java', `Проверка Java ${javaMajor}…`, null, true);
      let javaBytes = 0;
      let lastJavaEmit = 0;
      const javaExe = await ensureJava(sharedDir, javaMajor, {
        customPath: javaPath,
        log,
        onBytes: (n) => {
          javaBytes += n;
          const now = Date.now();
          if (now - lastJavaEmit > 250) {
            lastJavaEmit = now;
            this.emitProgress('java', `Скачивание Java ${javaMajor} · ${(javaBytes / (1024 * 1024)).toFixed(1)} МБ`, null, true);
          }
        },
      });

      // Клиентский jar ванильной версии идёт в classpath последним
      const clientJar = path.join(sharedDir, 'versions', versionJson.jarId, `${versionJson.jarId}.jar`);
      const classpath = [...libs.classpath, clientJar];

      const args = buildLaunchArgs({
        versionJson,
        versionId: launchVersionId,
        gameDir,
        sharedDir,
        classpath,
        nativesDir,
        assetIndexId: assets.assetIndexId,
        account,
        memoryMb,
        extraJvmArgs,
        isLoggedIn: account.type !== 'offline',
        launcherVersion: this.appVersion,
      });

      this.emitProgress('launch', 'Запуск Minecraft…', 100);

      const logsDir = path.join(gameDir, 'logs');
      await fsp.mkdir(logsDir, { recursive: true });
      const logStream = fs.createWriteStream(path.join(logsDir, 'game.log'), { flags: 'a' });
      logStream.write(`\n=== ${new Date().toISOString()} · ${launchVersionId} · ${account.name} (${account.type}) ===\n`);
      log(`Инстанс: ${inst.name} (${inst.id})`);
      log(`Папка игры: ${gameDir}`);
      log(`Java: ${javaExe}`);
      log(`Патч Ely.by: ${libs.elyMode}`);

      const child = spawn(javaExe, [...args.jvmArgs, args.mainClass, ...args.gameArgs], {
        cwd: gameDir,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      this.gameProcess = child;

      child.stdout.on('data', (chunk) => {
        logStream.write(chunk);
        this.emit('game-output', chunk.toString());
      });
      child.stderr.on('data', (chunk) => {
        logStream.write(chunk);
        this.emit('game-output', chunk.toString());
      });
      child.on('error', (err) => {
        logStream.end();
        this.gameProcess = null;
        this.emit('exit', { code: -1, error: err.message, instanceId });
      });
      child.on('spawn', () => {
        touchPlayed(sharedDir, instanceId).catch(() => {});
        this.emit('started', { pid: child.pid, versionId: launchVersionId, instanceId });
      });
      child.on('exit', (code, signal) => {
        logStream.end();
        this.gameProcess = null;
        this.emit('exit', { code, signal, instanceId });
      });

      return { pid: child.pid };
    } finally {
      this.preparing = false;
    }
  }
}

module.exports = { Launcher };
