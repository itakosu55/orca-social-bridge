// Discord Gateway の WebSocket フレームをデコードするモジュール
// テキスト JSON / バイナリ zlib-stream（Z_SYNC_FLUSH 連結ストリーム）/ 単発 zlib / zstd-stream 判定に対応

import { sanitizeUrl } from '@orca-social-bridge/core';

const ZLIB_SUFFIX = new Uint8Array([0x00, 0x00, 0xff, 0xff]);
const ZSTD_MAGIC = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd]);

export interface GatewayUrlInfo {
  sanitizedUrl: string;
  hostname: string;
  isDiscordGateway: boolean;
  isLocalMock: boolean;
  encoding: string;
  compress: string;
  version: string | null;
}

export interface DecodedFrameResult {
  status: 'decoded' | 'buffered' | 'unsupported' | 'error' | 'ignored';
  frameKind: 'text' | 'binary' | 'other';
  compression: string;
  encoding: string;
  rawByteLength: number;
  payload?: unknown;
  reason?: string;
}

/**
 * WebSocket URL から Discord Gateway / ローカルモック判定および圧縮・エンコーディング設定を抽出する。
 */
export function parseGatewayUrlInfo(rawUrl: string): GatewayUrlInfo {
  const sanitizedUrl = sanitizeUrl(rawUrl);
  const result: GatewayUrlInfo = {
    sanitizedUrl,
    hostname: '',
    isDiscordGateway: false,
    isLocalMock: false,
    encoding: 'json',
    compress: 'none',
    version: null,
  };

  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return result;
  }

  try {
    const url = new URL(rawUrl);
    result.hostname = url.hostname.toLowerCase();
    result.isDiscordGateway =
      result.hostname === 'gateway.discord.gg' ||
      result.hostname.endsWith('.discord.gg') ||
      result.hostname.endsWith('.discord.media') ||
      result.hostname.endsWith('.discord.com');
    result.isLocalMock =
      result.hostname === '127.0.0.1' ||
      result.hostname === 'localhost' ||
      result.hostname === '[::1]';

    const encoding = url.searchParams.get('encoding');
    if (encoding) result.encoding = encoding.toLowerCase();

    const compress = url.searchParams.get('compress');
    if (compress) result.compress = compress.toLowerCase();

    const version = url.searchParams.get('v');
    if (version) result.version = version;
  } catch {
    // パース不能時は既定値を返す
  }

  return result;
}

/**
 * Base64 文字列を Uint8Array に変換する（ブラウザ・Node 共通）。
 */
export function base64ToBytes(base64: string): Uint8Array {
  if (typeof base64 !== 'string' || base64.length === 0) {
    return new Uint8Array(0);
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * 複数の Uint8Array を 1 つに連結する。
 */
export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * 末尾が zlib の Z_SYNC_FLUSH マーカー（00 00 ff ff）か判定する。
 */
export function hasZlibSyncFlushSuffix(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  const len = bytes.byteLength;
  return (
    bytes[len - 4] === ZLIB_SUFFIX[0] &&
    bytes[len - 3] === ZLIB_SUFFIX[1] &&
    bytes[len - 2] === ZLIB_SUFFIX[2] &&
    bytes[len - 1] === ZLIB_SUFFIX[3]
  );
}

/**
 * RFC 1950 zlib ヘッダ（CM=8 かつチェックサム適合）を持つか判定する。
 */
export function hasZlibHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 2) return false;
  const cmf = bytes[0]!;
  const flg = bytes[1]!;
  if ((cmf & 0x0f) !== 8) return false;
  return ((cmf << 8) + flg) % 31 === 0;
}

/**
 * zstd フレームヘッダ（28 b5 2f fd）か判定する。
 */
export function hasZstdHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  return (
    bytes[0] === ZSTD_MAGIC[0] &&
    bytes[1] === ZSTD_MAGIC[1] &&
    bytes[2] === ZSTD_MAGIC[2] &&
    bytes[3] === ZSTD_MAGIC[3]
  );
}

/**
 * Erlang External Term Format (ETF) の先頭マジックバイト（0x83）か判定する。
 */
export function hasEtfHeader(bytes: Uint8Array): boolean {
  return bytes.byteLength > 0 && bytes[0] === 0x83;
}

/**
 * 実行環境の DecompressionStream が指定フォーマットに対応しているか確認する。
 */
export function isDecompressionFormatSupported(format: string): boolean {
  if (typeof DecompressionStream !== 'function') {
    return false;
  }
  try {
    new DecompressionStream(format as CompressionFormat);
    return true;
  } catch {
    return false;
  }
}

/**
 * 単発の zlib 圧縮データを展開する（ストリーム共有なし）。
 */
export async function inflateStandaloneZlib(bytes: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate');
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  const writePromise = (async () => {
    await writer.write(bytes as BufferSource);
    await writer.close();
  })();
  const outChunks: Uint8Array[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) outChunks.push(value);
    }
    await writePromise;
  } finally {
    writer.releaseLock();
    reader.releaseLock();
  }
  return concatBytes(outChunks);
}

/**
 * 1 本の WebSocket 接続にわたる持続的な zlib-stream（Z_SYNC_FLUSH）を
 * ブラウザ標準の DecompressionStream('deflate') で逐次展開するクラス。
 */
export class PersistentStreamInflator {
  readonly format: string;
  readonly expectJson: boolean;
  readonly idleDrainMs: number;
  private readonly stream: DecompressionStream;
  private readonly writer: WritableStreamDefaultWriter<BufferSource>;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private pendingRead: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  private queue: Promise<void> = Promise.resolve();
  broken = false;

  constructor(format = 'deflate', options: { expectJson?: boolean; idleDrainMs?: number } = {}) {
    this.format = format;
    this.expectJson = options.expectJson ?? true;
    this.idleDrainMs = options.idleDrainMs ?? 25;
    this.stream = new DecompressionStream(format as CompressionFormat);
    this.writer = this.stream.writable.getWriter();
    this.reader = this.stream.readable.getReader();
  }

  /**
   * Z_SYNC_FLUSH 境界まで揃った圧縮チャンクを投入し、展開結果バイト列を得る。
   */
  inflateMessage(bytes: Uint8Array): Promise<Uint8Array> {
    const task = this.queue.then(() => this.inflateMessageInternal(bytes));
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async inflateMessageInternal(bytes: Uint8Array): Promise<Uint8Array> {
    if (this.broken) {
      throw new Error('ストリーム展開器が破損状態のため再接続が必要です');
    }

    let writeDone = false;
    let writeError: unknown = null;

    // 大きなフレーム（READY 等）でバックプレッシャによるデッドロックを防ぐため書き込みと並行して読む
    const writePromise = this.writer.write(bytes as BufferSource).then(
      () => {
        writeDone = true;
      },
      (err: unknown) => {
        writeDone = true;
        writeError = err;
      },
    );

    const outChunks: Uint8Array[] = [];
    let decodedText = '';
    const messageTextDecoder = new TextDecoder('utf-8');
    const IDLE_SENTINEL = Symbol('idle');

    try {
      while (true) {
        if (!this.pendingRead) {
          this.pendingRead = this.reader.read();
        }

        let result: ReadableStreamReadResult<Uint8Array> | typeof IDLE_SENTINEL;
        if (writeDone) {
          if (writeError) throw writeError;
          const waitMs = outChunks.length > 0 ? this.idleDrainMs : Math.max(this.idleDrainMs * 8, 250);
          result = await Promise.race([
            this.pendingRead,
            new Promise<typeof IDLE_SENTINEL>((resolve) => {
              setTimeout(() => resolve(IDLE_SENTINEL), waitMs);
            }),
          ]);
        } else {
          result = await Promise.race([
            this.pendingRead,
            writePromise.then((): typeof IDLE_SENTINEL => IDLE_SENTINEL),
          ]);
          if (result === IDLE_SENTINEL) {
            if (writeError) throw writeError;
            continue;
          }
        }

        if (result === IDLE_SENTINEL) {
          break;
        }

        this.pendingRead = null;
        if (result.done) {
          break;
        }
        if (result.value && result.value.byteLength > 0) {
          outChunks.push(result.value);
          if (this.expectJson) {
            decodedText += messageTextDecoder.decode(result.value, { stream: true });
            const trimmed = decodedText.trim();
            if (
              (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
              (trimmed.startsWith('[') && trimmed.endsWith(']'))
            ) {
              try {
                JSON.parse(trimmed);
                await writePromise;
                if (writeError) throw writeError;
                break;
              } catch {
                // JSON が途中なので次チャンクを待つ
              }
            }
          }
        }
      }

      await writePromise;
      if (writeError) throw writeError;

      return concatBytes(outChunks);
    } catch (err) {
      this.broken = true;
      throw err;
    }
  }

  async close(): Promise<void> {
    try {
      await this.queue;
    } catch {
      // 無視
    }
    this.broken = true;
    try {
      await this.reader.cancel();
    } catch {
      // 無視
    }
    try {
      await this.writer.abort();
    } catch {
      // 無視
    }
  }
}

/**
 * 1 本の WebSocket 接続（requestId）に紐づくフレームデコーダ。
 */
export class WsConnectionDecoder {
  readonly urlInfo: GatewayUrlInfo;
  detectedCompression: string;
  detectedEncoding: string;
  private pendingBinaryChunks: Uint8Array[] = [];
  private streamInflator: PersistentStreamInflator | null = null;
  private hasSeenBinaryStart = false;
  private readonly textDecoder = new TextDecoder('utf-8');

  constructor(rawUrl: string) {
    this.urlInfo = parseGatewayUrlInfo(rawUrl);
    this.detectedCompression = this.urlInfo.compress;
    this.detectedEncoding = this.urlInfo.encoding;
  }

  async decodeFrame(frameResponse: { opcode?: number; payloadData?: string }): Promise<DecodedFrameResult> {
    const opcode = frameResponse?.opcode;
    const payloadData = typeof frameResponse?.payloadData === 'string' ? frameResponse.payloadData : '';

    if (opcode === 1) {
      const rawByteLength = new TextEncoder().encode(payloadData).byteLength;
      return this.parseTextPayload(payloadData, 'text', 'none', rawByteLength);
    }

    if (opcode === 2) {
      let bytes: Uint8Array;
      try {
        bytes = base64ToBytes(payloadData);
      } catch (err) {
        return {
          status: 'error',
          frameKind: 'binary',
          compression: this.detectedCompression,
          encoding: this.detectedEncoding,
          rawByteLength: 0,
          reason: `Base64 デコード失敗: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      return this.decodeBinaryBytes(bytes);
    }

    return {
      status: 'ignored',
      frameKind: 'other',
      compression: this.detectedCompression,
      encoding: this.detectedEncoding,
      rawByteLength: 0,
      reason: `制御フレーム (opcode=${String(opcode)})`,
    };
  }

  private async decodeBinaryBytes(bytes: Uint8Array): Promise<DecodedFrameResult> {
    const rawByteLength = bytes.byteLength;
    if (rawByteLength === 0) {
      return {
        status: 'ignored',
        frameKind: 'binary',
        compression: this.detectedCompression,
        encoding: this.detectedEncoding,
        rawByteLength: 0,
        reason: '空バイナリフレーム',
      };
    }

    if (this.detectedCompression === 'zstd-stream' || hasZstdHeader(bytes)) {
      this.detectedCompression = 'zstd-stream';
      if (!isDecompressionFormatSupported('zstd')) {
        return {
          status: 'unsupported',
          frameKind: 'binary',
          compression: 'zstd-stream',
          encoding: this.detectedEncoding,
          rawByteLength,
          reason:
            'zstd-stream を検出しましたが、ブラウザ標準の DecompressionStream は zstd 未対応です（REST 取得または WASM zstd デコーダが必要）',
        };
      }
      try {
        if (!this.streamInflator) {
          this.streamInflator = new PersistentStreamInflator('zstd', {
            expectJson: this.detectedEncoding === 'json',
          });
        }
        const inflated = await this.streamInflator.inflateMessage(bytes);
        return this.handleDecompressedBytes(inflated, 'zstd-stream', rawByteLength);
      } catch (err) {
        return {
          status: 'error',
          frameKind: 'binary',
          compression: 'zstd-stream',
          encoding: this.detectedEncoding,
          rawByteLength,
          reason: `zstd-stream 展開エラー: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    if (this.detectedCompression === 'none' && (this.detectedEncoding === 'etf' || hasEtfHeader(bytes))) {
      this.detectedEncoding = 'etf';
      return {
        status: 'unsupported',
        frameKind: 'binary',
        compression: 'none',
        encoding: 'etf',
        rawByteLength,
        reason: 'ETF (Erlang External Term Format) エンコーディングは JSON パーサ対象外です',
      };
    }

    const looksLikeZlibStream =
      this.detectedCompression === 'zlib-stream' ||
      hasZlibSyncFlushSuffix(bytes) ||
      this.pendingBinaryChunks.length > 0;

    if (looksLikeZlibStream) {
      this.detectedCompression = 'zlib-stream';
      this.pendingBinaryChunks.push(bytes);

      if (!hasZlibSyncFlushSuffix(bytes)) {
        return {
          status: 'buffered',
          frameKind: 'binary',
          compression: 'zlib-stream',
          encoding: this.detectedEncoding,
          rawByteLength,
          reason: '分割された zlib-stream チャンクをバッファ中',
        };
      }

      const fullFrame = concatBytes(this.pendingBinaryChunks);
      this.pendingBinaryChunks = [];

      if (!this.hasSeenBinaryStart && !hasZlibHeader(fullFrame)) {
        return {
          status: 'error',
          frameKind: 'binary',
          compression: 'zlib-stream',
          encoding: this.detectedEncoding,
          rawByteLength: fullFrame.byteLength,
          reason:
            'zlib-stream の途中フレームを検出しました（接続開始後にアタッチしたか SW が再起動したため展開辞書が欠落。ページ再読み込みで最初から捕捉可能）',
        };
      }

      this.hasSeenBinaryStart = true;

      try {
        if (!this.streamInflator || this.streamInflator.broken) {
          this.streamInflator = new PersistentStreamInflator('deflate', {
            expectJson: this.detectedEncoding === 'json',
          });
        }
        const inflated = await this.streamInflator.inflateMessage(fullFrame);
        return this.handleDecompressedBytes(inflated, 'zlib-stream', fullFrame.byteLength);
      } catch (err) {
        return {
          status: 'error',
          frameKind: 'binary',
          compression: 'zlib-stream',
          encoding: this.detectedEncoding,
          rawByteLength: fullFrame.byteLength,
          reason: `zlib-stream 展開エラー: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    if (hasZlibHeader(bytes)) {
      this.detectedCompression = 'zlib';
      try {
        const inflated = await inflateStandaloneZlib(bytes);
        return this.handleDecompressedBytes(inflated, 'zlib', rawByteLength);
      } catch (err) {
        return {
          status: 'error',
          frameKind: 'binary',
          compression: 'zlib',
          encoding: this.detectedEncoding,
          rawByteLength,
          reason: `zlib 展開エラー: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    return {
      status: 'unsupported',
      frameKind: 'binary',
      compression: this.detectedCompression === 'none' ? 'unknown-binary' : this.detectedCompression,
      encoding: this.detectedEncoding,
      rawByteLength,
      reason: '未対応または接続途中のバイナリフレームです（ヘッダ判別不可）',
    };
  }

  private handleDecompressedBytes(
    bytes: Uint8Array,
    compression: string,
    rawByteLength: number,
  ): DecodedFrameResult {
    if (this.detectedEncoding === 'etf' || hasEtfHeader(bytes)) {
      this.detectedEncoding = 'etf';
      return {
        status: 'unsupported',
        frameKind: 'binary',
        compression,
        encoding: 'etf',
        rawByteLength,
        reason: '展開後のペイロードが ETF 形式のため JSON パース対象外です',
      };
    }

    const text = this.textDecoder.decode(bytes);
    return this.parseTextPayload(text, 'binary', compression, rawByteLength);
  }

  private parseTextPayload(
    text: string,
    frameKind: 'text' | 'binary',
    compression: string,
    rawByteLength: number,
  ): DecodedFrameResult {
    try {
      const payload: unknown = JSON.parse(text);
      return {
        status: 'decoded',
        frameKind,
        compression,
        encoding: 'json',
        rawByteLength,
        payload,
      };
    } catch (err) {
      return {
        status: 'error',
        frameKind,
        compression,
        encoding: this.detectedEncoding,
        rawByteLength,
        reason: `JSON パースエラー: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async close(): Promise<void> {
    this.pendingBinaryChunks = [];
    if (this.streamInflator) {
      await this.streamInflator.close();
      this.streamInflator = null;
    }
  }
}
