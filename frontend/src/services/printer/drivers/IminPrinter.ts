import { NativeModules, Platform } from 'react-native';
import {
  PrinterStatusResult,
  PrintResult,
  UniversalPrinterConfig,
} from '../PrinterTypes';
import { PrinterFormatter } from '../PrinterFormatter';

const { IminPrinterModule } = NativeModules;

function toBase64(data: Uint8Array | string): string {
  if (typeof data === 'string') {
    const bytes = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) {
      bytes[i] = data.charCodeAt(i) & 0xff;
    }
    data = bytes;
  }
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let result = '';
  for (let i = 0; i < data.length; i += 3) {
    const b1 = data[i];
    const b2 = i + 1 < data.length ? data[i + 1] : 0;
    const b3 = i + 2 < data.length ? data[i + 2] : 0;
    const hasB2 = i + 1 < data.length;
    const hasB3 = i + 2 < data.length;
    result += chars[b1 >> 2];
    result += chars[((b1 & 3) << 4) | (b2 >> 4)];
    result += hasB2 ? chars[((b2 & 15) << 2) | (b3 >> 6)] : '=';
    result += hasB3 ? chars[b3 & 63] : '=';
  }
  return result;
}

export class IminPrinterDriver {
  readonly type = 'IMIN' as const;
  private initialized = false;
  private jobQueue: Promise<any> = Promise.resolve();

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.jobQueue.then(task, task);
    this.jobQueue = run.catch(() => {});
    return run;
  }

  public isModulePresent(): boolean {
    return Platform.OS === 'android' && Boolean(IminPrinterModule);
  }

  public async connect(config: UniversalPrinterConfig): Promise<PrinterStatusResult> {
    if (!this.isModulePresent()) {
      return {
        connected: false,
        status: 'OFFLINE',
        type: this.type,
        printerName: config.printerName || 'iMin Built-in Thermal Printer',
        paperWidth: config.paperWidth || '80mm',
        errorMessage: 'iMin native module unavailable on this platform.',
      };
    }

    try {
      const res = await IminPrinterModule.initPrinter();
      const ready = Boolean(res?.ready) && res?.code === 0;
      this.initialized = ready || res?.code !== -1;
      return {
        connected: ready,
        status: ready ? 'CONNECTED' : (res?.status || 'OFFLINE'),
        type: this.type,
        printerName: config.printerName || 'iMin Built-in Thermal Printer',
        paperWidth: config.paperWidth || '80mm',
        errorMessage: ready ? undefined : (res?.message || 'iMin printer service unavailable'),
        details: res,
      };
    } catch (err: any) {
      this.initialized = false;
      return {
        connected: false,
        status: 'OFFLINE',
        type: this.type,
        printerName: config.printerName || 'iMin Built-in Thermal Printer',
        paperWidth: config.paperWidth || '80mm',
        errorMessage: err?.message || 'Failed to initialize iMin printer service',
      };
    }
  }

  public async getStatus(config: UniversalPrinterConfig): Promise<PrinterStatusResult> {
    if (!this.isModulePresent()) {
      return this.connect(config);
    }
    if (!this.initialized) {
      return this.connect(config);
    }
    try {
      const res = await IminPrinterModule.getPrinterStatus();
      const ready = Boolean(res?.ready) && res?.code === 0;
      if (res?.code === -1) {
        return this.connect(config);
      }
      return {
        connected: ready,
        status: ready ? 'CONNECTED' : (res?.status || 'ERROR'),
        type: this.type,
        printerName: config.printerName || 'iMin Built-in Thermal Printer',
        paperWidth: config.paperWidth || '80mm',
        errorMessage: ready ? undefined : (res?.message || 'iMin printer not ready'),
        details: res,
      };
    } catch (err: any) {
      return {
        connected: false,
        status: 'ERROR',
        type: this.type,
        printerName: config.printerName || 'iMin Built-in Thermal Printer',
        paperWidth: config.paperWidth || '80mm',
        errorMessage: err?.message || 'Failed to query iMin printer status',
      };
    }
  }

  public async printRaw(
    rawBytes: Uint8Array | string,
    config: UniversalPrinterConfig
  ): Promise<boolean> {
    return this.enqueue(async () => {
      const status = await this.getStatus(config);
      if (!status.connected) {
        throw new Error(status.errorMessage || 'iMin printer is not ready');
      }
      const b64 = toBase64(rawBytes);
      await IminPrinterModule.sendRawData(b64);
      return true;
    });
  }

  public async testPrint(config: UniversalPrinterConfig): Promise<PrintResult> {
    const startTime = Date.now();
    const jobId = `IMIN-${Date.now()}`;
    try {
      const testBytes = PrinterFormatter.buildTestPrint(
        'IMIN',
        config.printerName || 'iMin Built-in Thermal Printer',
        {},
        config.paperWidth || '80mm'
      );
      await this.printRaw(testBytes, config);
      return {
        success: true,
        jobId,
        printerType: 'IMIN',
        printerName: config.printerName || 'iMin Built-in Thermal Printer',
        message: 'Test print completed on iMin built-in printer',
        durationMs: Date.now() - startTime,
      };
    } catch (err: any) {
      return {
        success: false,
        jobId,
        printerType: 'IMIN',
        printerName: config.printerName || 'iMin Built-in Thermal Printer',
        message: err?.message || 'iMin test print failed',
        durationMs: Date.now() - startTime,
      };
    }
  }

  public async disconnect(): Promise<boolean> {
    if (!this.isModulePresent()) return true;
    try {
      await IminPrinterModule.disconnect();
      this.initialized = false;
      return true;
    } catch (_) {
      return true;
    }
  }
}

export const iminPrinterDriver = new IminPrinterDriver();
