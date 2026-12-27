import { common } from '@kit.AbilityKit';
import { fileIo as fs, picker } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { webview } from '@kit.ArkWeb';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { WebBackRouter } from './WebBackRouter';
import { CoreOcrService } from './CoreOcrService';

const DOMAIN = 0x0000;
const TAG = 'BaoxiaoBridge';

/**
 * HarmonyOS native side of the export bridge.
 * JS streams a Blob in base64 chunks into an app-cache temp file, then
 * finishSave() opens the system document picker and copies the file to
 * the user selected URI.
 */
export class BaoxiaoBridge {
  private context: common.UIAbilityContext | null = null;
  private controller: webview.WebviewController | null = null;
  private files: Map<string, string> = new Map<string, string>();
  private ocrFiles: Map<string, string> = new Map<string, string>();
  private previewFiles: Map<string, string> = new Map<string, string>();
  private previewMimes: Map<string, string> = new Map<string, string>();
  private seq: number = 0;
  private ocrSeq: number = 0;
  private previewSeq: number = 0;
  private helper: util.Base64Helper = new util.Base64Helper();

  constructor() {
  }

  exitApp(): void {
    WebBackRouter.requestExit();
  }

  init(context: common.UIAbilityContext, controller: webview.WebviewController): void {
    this.context = context;
    this.controller = controller;
  }

  beginSave(displayName: string): string {
    if (this.context === null) {
      return '';
    }
    const dir = this.context.cacheDir + '/baoxiao_export';
    try {
      fs.mkdirSync(dir, true);
    } catch (err) {
      // The cache subdirectory normally already exists.
    }
    this.seq++;
    const token = 'exp_' + Date.now().toString() + '_' + this.seq.toString();
    const path = dir + '/' + token + '.tmp';
    try {
      const file = fs.openSync(path, fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE | fs.OpenMode.TRUNC);
      fs.closeSync(file);
      this.files.set(token, path);
      return token;
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'beginSave failed: %{public}s', JSON.stringify(err));
      return '';
    }
  }

  appendChunk(token: string, base64Chunk: string): boolean {
    return this.appendBase64(this.files, token, base64Chunk);
  }

  private appendBase64(files: Map<string, string>, token: string, base64Chunk: string): boolean {
    const path = files.get(token);
    if (path === undefined) {
      return false;
    }
    if (base64Chunk.length === 0) {
      return true;
    }
    let fileFd: number = -1;
    try {
      const bytes: Uint8Array = this.helper.decodeSync(base64Chunk);
      const file = fs.openSync(path, fs.OpenMode.WRITE_ONLY | fs.OpenMode.APPEND);
      fileFd = file.fd;
      const exact: ArrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      fs.writeSync(fileFd, exact);
      return true;
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'appendChunk failed: %{public}s', JSON.stringify(err));
      return false;
    } finally {
      if (fileFd >= 0) {
        try {
          fs.closeSync(fileFd);
        } catch (err) {
        }
      }
    }
  }

  finishSave(token: string, displayName: string): void {
    const path = this.files.get(token);
    if (path === undefined) {
      this.notifySaveResult(token, '__ERROR__:临时文件不存在');
      return;
    }
    this.files.delete(token);
    this.saveWithPicker(token, path, displayName).catch((err: BusinessError) => {
      hilog.error(DOMAIN, TAG, 'saveWithPicker rejected: %{public}s', JSON.stringify(err));
    });
  }

  cancelSave(token: string): void {
    const path = this.files.get(token);
    if (path !== undefined) {
      this.files.delete(token);
      this.removeTemp(path);
    }
  }

  /* ---------- Web 兜底 OCR 之前的“原生优先”Core Vision 通路 ---------- */
  beginOcr(): string {
    if (this.context === null) {
      return '';
    }
    const dir = this.context.cacheDir + '/baoxiao_ocr';
    try {
      fs.mkdirSync(dir, true);
    } catch (err) {
      // normally already exists
    }
    this.ocrSeq++;
    const token = 'ocr_' + Date.now().toString() + '_' + this.ocrSeq.toString();
    const path = dir + '/' + token + '.tmp';
    try {
      const file = fs.openSync(path, fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE | fs.OpenMode.TRUNC);
      fs.closeSync(file);
      this.ocrFiles.set(token, path);
      return token;
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'beginOcr failed: %{public}s', JSON.stringify(err));
      return '';
    }
  }

  appendOcrChunk(token: string, base64Chunk: string): boolean {
    return this.appendBase64(this.ocrFiles, token, base64Chunk);
  }

  finishOcr(token: string): void {
    const path = this.ocrFiles.get(token);
    const ctx = this.context;
    if (path === undefined || ctx === null) {
      if (path !== undefined) {
        this.ocrFiles.delete(token);
        this.removeTemp(path);
      }
      this.notifyOcrResult(token, '__ERROR__:原生 OCR 临时文件或上下文不可用');
      return;
    }
    this.ocrFiles.delete(token);
    CoreOcrService.recognizeFile(ctx, path).then((json: string) => {
      this.removeTemp(path);
      this.notifyOcrResult(token, json);
    }).catch((err: Error) => {
      this.removeTemp(path);
      const msg = err.message ? err.message : '原生 OCR 失败';
      this.notifyOcrResult(token, '__ERROR__:' + msg);
    });
  }

  cancelOcr(token: string): void {
    const path = this.ocrFiles.get(token);
    if (path !== undefined) {
      this.ocrFiles.delete(token);
      this.removeTemp(path);
    }
  }

  /* ---------- 原生托管图片预览：网页把图片字节分块写入缓存，由 onInterceptRequest 以 https 同源返回 ----------
     ArkWeb 自定义 HTTPS 虚拟域名页面加载 blob:/data: 大图不稳定，改由原生直接返回 ArrayBuffer 最可靠。 */
  beginPreview(mime: string): string {
    if (this.context === null) {
      return '';
    }
    const dir = this.context.cacheDir + '/baoxiao_preview';
    try {
      fs.mkdirSync(dir, true);
    } catch (err) {
      // normally already exists
    }
    this.previewSeq++;
    const token = 'pv_' + Date.now().toString() + '_' + this.previewSeq.toString();
    const path = dir + '/' + token + '.bin';
    try {
      const file = fs.openSync(path, fs.OpenMode.CREATE | fs.OpenMode.READ_WRITE | fs.OpenMode.TRUNC);
      fs.closeSync(file);
      this.previewFiles.set(token, path);
      this.previewMimes.set(token, this.safePreviewMime(mime));
      return token;
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'beginPreview failed: %{public}s', JSON.stringify(err));
      return '';
    }
  }

  appendPreviewChunk(token: string, base64Chunk: string): boolean {
    return this.appendBase64(this.previewFiles, token, base64Chunk);
  }

  cancelPreview(token: string): void {
    const path = this.previewFiles.get(token);
    if (path !== undefined) {
      this.previewFiles.delete(token);
      this.previewMimes.delete(token);
      this.removeTemp(path);
    }
  }

  getPreviewMime(token: string): string {
    const mime = this.previewMimes.get(token);
    return mime === undefined ? 'application/octet-stream' : mime;
  }

  getPreviewData(token: string): ArrayBuffer | null {
    const path = this.previewFiles.get(token);
    if (path === undefined) {
      return null;
    }
    let fileFd: number = -1;
    try {
      fileFd = fs.openSync(path, fs.OpenMode.READ_ONLY).fd;
      const size: number = fs.statSync(path).size;
      if (size <= 0 || size > 30 * 1024 * 1024) {
        return null;
      }
      const buf = new ArrayBuffer(size);
      fs.readSync(fileFd, buf);
      return buf;
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'getPreviewData failed: %{public}s', JSON.stringify(err));
      return null;
    } finally {
      if (fileFd >= 0) {
        try { fs.closeSync(fileFd); } catch (err) { /* ignore */ }
      }
    }
  }

  private safePreviewMime(mime: string): string {
    const low = mime.toLowerCase();
    if (low === 'image/png' || low === 'image/webp' || low === 'image/gif' ||
      low === 'image/bmp' || low === 'image/jpeg' || low === 'image/jpg') {
      return low === 'image/jpg' ? 'image/jpeg' : low;
    }
    return 'image/jpeg';
  }

  private notifyOcrResult(token: string, result: string): void {
    if (this.controller === null) {
      return;
    }
    const script = '(function(){try{if(window.__ohosOcrDone){window.__ohosOcrDone(' +
      JSON.stringify(token) + ',' + JSON.stringify(result) + ');}}catch(e){}})()';
    try {
      this.controller.runJavaScript(script, (err: BusinessError) => {
        if (err) {
          hilog.error(DOMAIN, TAG, 'notifyOcrResult failed: %{public}s', JSON.stringify(err));
        }
      });
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'notifyOcrResult exception: %{public}s', JSON.stringify(err));
    }
  }

  private async saveWithPicker(token: string, tempPath: string, displayName: string): Promise<void> {
    const ctx = this.context;
    if (ctx === null) {
      this.removeTemp(tempPath);
      this.notifySaveResult(token, '__ERROR__:应用上下文不可用');
      return;
    }
    try {
      const options = new picker.DocumentSaveOptions();
      const safeName = this.safeName(displayName);
      options.newFileNames = [safeName];
      const documentPicker = new picker.DocumentViewPicker(ctx);
      const uris: Array<string> = await documentPicker.save(options);
      if (uris.length === 0) {
        this.removeTemp(tempPath);
        this.notifySaveResult(token, '__CANCEL__');
        return;
      }
      const uri = uris[0];
      const dst = fs.openSync(uri, fs.OpenMode.WRITE_ONLY | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
      try {
        fs.copyFileSync(tempPath, dst.fd, 0);
      } finally {
        fs.closeSync(dst);
      }
      this.removeTemp(tempPath);
      this.notifySaveResult(token, uri);
    } catch (err) {
      const e = err as BusinessError;
      hilog.error(DOMAIN, TAG, 'saveWithPicker failed: %{public}s', JSON.stringify(e));
      this.removeTemp(tempPath);
      const msg = e.message ? e.message : '保存失败';
      this.notifySaveResult(token, '__ERROR__:' + msg);
    }
  }

  private safeName(name: string): string {
    let out = name.replace(/[\\/:*?"<>|]/g, '_').trim();
    if (out.length === 0) {
      out = 'baoxiao_export';
    }
    if (out.length > 120) {
      out = out.substring(0, 120);
    }
    return out;
  }

  private removeTemp(path: string): void {
    try {
      fs.unlinkSync(path);
    } catch (err) {
    }
  }

  private notifySaveResult(token: string, result: string): void {
    if (this.controller === null) {
      return;
    }
    const script = '(function(){try{if(window.__ohosSaveDone){window.__ohosSaveDone(' +
      JSON.stringify(token) + ',' + JSON.stringify(result) + ');}}catch(e){}})()';
    try {
      this.controller.runJavaScript(script, (err: BusinessError) => {
        if (err) {
          hilog.error(DOMAIN, TAG, 'runJavaScript failed: %{public}s', JSON.stringify(err));
        }
      });
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'notifySaveResult exception: %{public}s', JSON.stringify(err));
    }
  }
}
