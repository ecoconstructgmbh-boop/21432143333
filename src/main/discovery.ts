import dgram from "node:dgram";
import os from "node:os";
import { SpaceInfo } from "../shared/types";

const DISCOVERY_PORT = 41445;
const DISCOVERY_INTERVAL_MS = 3000;
const STALE_AFTER_MS = 15000;

type Announcement = {
  type: "obmen-po-wifi";
  id: string;
  name: string;
  url: string;
  port: number;
};

export class DiscoveryService {
  private socket: dgram.Socket | null = null;
  private interval: NodeJS.Timeout | null = null;
  private readonly peers = new Map<string, SpaceInfo>();

  constructor(
    private readonly localId: string,
    private readonly localName: string,
    private readonly getPort: () => number,
    private readonly onChanged: () => void
  ) {}

  start(): void {
    if (this.socket) {
      return;
    }

    this.socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    this.socket.on("message", (message, remote) => this.handleMessage(message, remote.address));
    this.socket.bind(DISCOVERY_PORT, () => {
      this.socket?.setBroadcast(true);
      this.broadcast();
      this.interval = setInterval(() => {
        this.broadcast();
        this.prune();
      }, DISCOVERY_INTERVAL_MS);
    });
  }

  listSpaces(): SpaceInfo[] {
    this.prune(false);
    return Array.from(this.peers.values()).sort((a, b) => a.name.localeCompare(b.name, "ru"));
  }

  stop(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    this.socket?.close();
    this.socket = null;
  }

  private broadcast(): void {
    const port = this.getPort();
    if (!this.socket || !port) {
      return;
    }

    const payload: Announcement = {
      type: "obmen-po-wifi",
      id: this.localId,
      name: this.localName,
      url: `http://${getLanIp()}:${port}`,
      port
    };
    const data = Buffer.from(JSON.stringify(payload), "utf8");
    this.socket.send(data, DISCOVERY_PORT, "255.255.255.255");
  }

  private handleMessage(message: Buffer, remoteAddress: string): void {
    let payload: Announcement;
    try {
      payload = JSON.parse(message.toString("utf8")) as Announcement;
    } catch {
      return;
    }

    if (payload.type !== "obmen-po-wifi" || payload.id === this.localId || !payload.port) {
      return;
    }

    const url = `http://${remoteAddress}:${payload.port}`;
    const previous = this.peers.get(payload.id);
    this.peers.set(payload.id, {
      id: payload.id,
      name: payload.name || `Компьютер ${remoteAddress}`,
      host: remoteAddress,
      url,
      isLocal: false,
      lastSeen: Date.now()
    });

    if (!previous || previous.url !== url || previous.name !== payload.name) {
      this.onChanged();
    }
  }

  private prune(emit = true): void {
    const now = Date.now();
    let changed = false;
    for (const [id, peer] of this.peers) {
      if (peer.lastSeen && now - peer.lastSeen > STALE_AFTER_MS) {
        this.peers.delete(id);
        changed = true;
      }
    }
    if (changed && emit) {
      this.onChanged();
    }
  }
}

export function getLanIp(): string {
  const interfaces = os.networkInterfaces();
  for (const addresses of Object.values(interfaces)) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) {
        return address.address;
      }
    }
  }
  return "127.0.0.1";
}
