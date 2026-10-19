/**
 * A CP Plus for tests: puts headers and frames on a fake port and reads back
 * what our side wrote. Each step settles the microtasks the fake port uses to
 * echo a write, so a step's return value is what the master saw in reply.
 */
import { checksumFor } from '../src/lin/checksum.js';
import { LIN_ID, rawPid } from '../src/lin/pid.js';
import { SID } from '../src/truma/decoder.js';
import { COMMAND_STATUS } from '../src/truma/fields.js';
import type { FakeWritablePort } from './fake-port.js';
import { statusBuffer, statusPayload, transferFrames } from './session.js';

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

export class ScriptedMaster {
  constructor(private readonly port: FakeWritablePort) {}

  /** Send a header and return what was written in answer, if anything. */
  async header(id: number): Promise<Uint8Array | null> {
    // A read-only port has nothing written, ever.
    const written = (this.port as { written?: Uint8Array[] }).written ?? [];
    const before = written.length;
    this.port.inject([0x00, 0x55, rawPid(id)]);
    await settle();
    return written.length > before ? written[before]! : null;
  }

  /** Send a complete frame, data published by the master or another slave. */
  async frame(id: number, data: number[]): Promise<void> {
    const pid = rawPid(id);
    this.port.inject([0x00, 0x55, pid, ...data, checksumFor(id, pid, data)]);
    await settle();
  }

  poll18(): Promise<Uint8Array | null> {
    return this.header(LIN_ID.DATA_PENDING);
  }

  poll3d(): Promise<Uint8Array | null> {
    return this.header(LIN_ID.TP_SLAVE_TO_MASTER);
  }

  /** The three display frames, as an idle CP Plus broadcasts them. */
  async display(): Promise<void> {
    await this.frame(LIN_ID.DISPLAY_0, [0xaa, 0xaa, 0xaa, 0xfa, 0x00, 0x01, 0xe0, 0x0f]);
    await this.frame(LIN_ID.DISPLAY_1, [0x46, 0x7b, 0xb6, 0x3c, 0x12, 0x01, 0xf0, 0x0f]);
    await this.frame(LIN_ID.DISPLAY_2, [0x87, 0x20, 0x10, 0x04, 0xff, 0xff, 0xff, 0xff]);
  }

  /** Broadcast Read by Identifier for the iNet box, then poll for the answer. */
  async readByIdentifier(): Promise<Uint8Array | null> {
    await this.frame(LIN_ID.TP_MASTER_TO_SLAVE, [0x7f, 0x06, 0xb2, 0x00, 0x17, 0x46, 0x00, 0x1f]);
    return this.poll3d();
  }

  /** Download a buffer to the box, then poll for its acknowledgement. */
  async download(cid: number, counter: number, payload: Uint8Array): Promise<Uint8Array | null> {
    this.port.inject(
      transferFrames(LIN_ID.TP_MASTER_TO_SLAVE, SID.DOWNLOAD, statusBuffer(cid, counter, payload)),
    );
    await settle();
    return this.poll3d();
  }

  /** Push the settings, as the CP Plus does every minute. */
  pushSettings(overrides: Record<string, number> = {}): Promise<Uint8Array | null> {
    return this.download(COMMAND_STATUS.cid, 0, statusPayload(overrides));
  }

  /** Acknowledge an upload by echoing its counter. */
  acknowledge(counter: number): Promise<Uint8Array | null> {
    return this.download(0x0d, counter, new Uint8Array(0));
  }

  /** Ask the box to upload, then poll until it stops answering; returns the frames. */
  async requestUpload(maxFrames = 8): Promise<Uint8Array[]> {
    await this.frame(LIN_ID.TP_MASTER_TO_SLAVE, [0x03, 0x10, 0x0b, 0xba, 0x00, 0x1f, 0x00, 0x1e]);
    await this.frame(LIN_ID.TP_MASTER_TO_SLAVE, [0x03, 0x21, 0x00, 0x00, 0x22, 0xff, 0xff, 0xff]);
    const frames: Uint8Array[] = [];
    for (let i = 0; i < maxFrames; i++) {
      const f = await this.poll3d();
      if (!f) break;
      frames.push(f);
    }
    return frames;
  }
}
