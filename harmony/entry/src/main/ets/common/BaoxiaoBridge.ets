import { common } from '@kit.AbilityKit';
import { fileIo as fs, picker } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { webview } from '@kit.ArkWeb';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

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
  private seq: number = 0;
  private helper: util.Base64Helper = new util.Base64Helper();

  constructor() {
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
    const path = this.files.get(token);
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
      fs.writeSync(fileFd, bytes.buffer);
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
