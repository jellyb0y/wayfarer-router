/**
 * The platform layer: the only code in this project that knows an operating system
 * exists. Everything above it takes and returns plain data, which is what makes the
 * planner testable without a board and a second platform implementation possible without
 * touching anything else.
 *
 * Every method is either a query or a mutation, never both, and mutations are only ever
 * called from the reconciler. In this epic there is no reconciler, so nothing here that
 * mutates is called at all — the whole surface in use is read-only.
 */

import { createApController, type ApController } from './ap.ts';
import { createBinaryDetector, type BinaryDetector } from './binaries.ts';
import { createClockController, type ClockController } from './clock.ts';
import { createHostReader, type HostReader } from './host.ts';
import {
  createDirectory,
  directoryWritable,
  fileMode,
  findMovedAside,
  moveAside,
  readManaged,
  removeMatchingEntries,
  removePath,
  restoreAside,
  writeAtomic,
} from './files.ts';
import { askResolver, resolveWith } from './dns.ts';
import { spawnScoped } from './exec.ts';
import { freeLoopbackPort } from './ports.ts';
import { createScratch } from './scratch.ts';
import * as installTree from './install-tree.ts';
import { fetchText } from './http.ts';
import { createJournalReader, type JournalReader } from './journal-reader.ts';
import { createNetReader, type NetReader } from './net.ts';
import { createNftController, type NftController } from './nft.ts';
import { createSupplicantController, type SupplicantController } from './supplicant.ts';
import { createSystemdController, type SystemdController } from './systemd.ts';
import { createWifiReader, type WifiReader } from './wifi.ts';
import { createPortalDevice, type PortalDevice } from './portal.ts';
import { readSysctl, writeSysctl } from './facts.ts';
import { counters as radioCounters, rebindUsb } from './radio-device.ts';

export interface Platform {
  systemd: SystemdController;
  net: NetReader;
  wifi: WifiReader;
  supplicant: SupplicantController;
  ap: ApController;
  nft: NftController;
  files: {
    readManaged: typeof readManaged;
    writeAtomic: typeof writeAtomic;
    fileMode: typeof fileMode;
    /**
     * Taking a foreign file over, and putting it back. Both live here rather than in the reconciler
     * because they are filesystem operations, and only this layer knows a filesystem exists.
     */
    moveAside: typeof moveAside;
    restoreAside: typeof restoreAside;
    /** Whether a directory can be written to, answered by trying rather than by reading permission bits. */
    directoryWritable: typeof directoryWritable;
    /**
     * Removal and creation, for the factory reset.
     *
     * Here rather than in the command that drives it, for the ordinary reason: only this layer knows a
     * filesystem exists, and the traps — that a missing path is already the desired state, that
     * `mkdir`'s mode is subject to the umask — are recorded here where the next caller will meet them.
     */
    removePath: typeof removePath;
    createDirectory: typeof createDirectory;
    removeMatchingEntries: typeof removeMatchingEntries;
    /** Files a takeover moved aside, discovered from the disk rather than from our own records. */
    findMovedAside: typeof findMovedAside;
  };
  /**
   * Kernel tunables.
   *
   * A read and a write, kept separate as everything else here is: the reconciler is the only caller of
   * the write, and reading is what the differ needs to know whether a write is required at all. Both
   * go through `/proc/sys` rather than the `sysctl` command — one file operation instead of a process,
   * and a missing key is an `ENOENT` rather than a message on standard error that has to be told apart
   * from a real failure.
   */
  sysctl: {
    read: typeof readSysctl;
    write: typeof writeSysctl;
  };
  clock: ClockController;
  host: HostReader;
  binaries: BinaryDetector;
  journal: JournalReader;
  /** Requests that leave the device. See `http.ts` for why its failures never carry the URL. */
  http: { fetchText: typeof fetchText };
  /** One name from one named resolver. See `dns.ts`. */
  dns: { resolveWith: typeof resolveWith; ask: typeof askResolver };
  /** The way past the tunnel for a client signing in to a network. See `portal.ts`. */
  portal: PortalDevice;
  /**
   * Processes that live for one request — a tunnel test's clients — with a private directory and a free
   * loopback port for them. See `exec.ts`, `scratch.ts` and `ports.ts`.
   */
  scoped: { spawn: typeof spawnScoped; scratch: typeof createScratch; freePort: typeof freeLoopbackPort };
  /** The installed bundle on disk, for an update. See `install-tree.ts`. */
  install: typeof installTree;
  /** The access point's radio as a device: its packet counters, and a USB reset. See `radio-device.ts`. */
  radio: { counters: typeof radioCounters; rebindUsb: typeof rebindUsb };
  close(): void;
}

export interface PlatformOptions {
  /** Directory for caches the platform layer owns, such as the core's schema. */
  cacheDir: string;
  /** Tool paths, overridable so a different distribution layout is configuration. */
  paths?: {
    ip?: string;
    iw?: string;
    nft?: string;
    hostapdCli?: string;
    systemctl?: string;
    systemdRun?: string;
    networkctl?: string;
    ping?: string;
    timedatectl?: string;
    journalctl?: string;
  };
  coreBinary?: string;
}

export function createPlatform(options: PlatformOptions): Platform {
  const paths = options.paths ?? {};

  const systemd = createSystemdController({
    ...(paths.systemctl ? { systemctlPath: paths.systemctl } : {}),
    ...(paths.systemdRun ? { systemdRunPath: paths.systemdRun } : {}),
  });
  const supplicant = createSupplicantController();

  const net = createNetReader(paths.ip, paths.networkctl, paths.ping);

  return {
    systemd,
    net,
    portal: createPortalDevice({
      net,
      ...(paths.nft ? { nftPath: paths.nft } : {}),
      ...(paths.ip ? { ipPath: paths.ip } : {}),
    }),
    wifi: createWifiReader(paths.iw),
    supplicant,
    ap: createApController(paths.hostapdCli),
    nft: createNftController(paths.nft),
    files: {
      readManaged,
      writeAtomic,
      fileMode,
      moveAside,
      restoreAside,
      directoryWritable,
      removePath,
      createDirectory,
      removeMatchingEntries,
      findMovedAside,
    },
    sysctl: { read: readSysctl, write: writeSysctl },
    clock: createClockController(paths.timedatectl, paths.systemctl),
    host: createHostReader(undefined, paths.systemctl),
    binaries: createBinaryDetector({
      cacheDir: options.cacheDir,
      ...(options.coreBinary ? { coreBinary: options.coreBinary } : {}),
    }),
    radio: { counters: radioCounters, rebindUsb },
    journal: createJournalReader(paths.journalctl),
    http: { fetchText },
    dns: { resolveWith, ask: askResolver },
    scoped: { spawn: spawnScoped, scratch: createScratch, freePort: freeLoopbackPort },
    install: installTree,
    close(): void {
      systemd.close();
      supplicant.close();
    },
  };
}

export type {
  ApController,
  BinaryDetector,
  ClockController,
  HostReader,
  JournalReader,
  NetReader,
  NftController,
  SupplicantController,
  SystemdController,
  WifiReader,
};
