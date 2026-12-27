import { common } from '@kit.AbilityKit';
import { textRecognition } from '@kit.CoreVisionKit';
import { image } from '@kit.ImageKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

const DOMAIN = 0x0000;
const TAG = 'CoreOcrService';

/**
 * HarmonyOS 原生优先 OCR：Core Vision Kit 通用文字识别。
 * 输入是网页分块写入应用缓存的压缩 JPEG；按调用顺序串行执行，
 * 返回 textRecognition 的原始 JSON（value/blocks/lines/words/cornerPoints）。
 * 当前设备/模拟器不支持或识别失败时，由网页自动回退到 PP-OCRv5 Web 引擎。
 */
export class CoreOcrService {
  private static ready: boolean = false;
  private static queue: Promise<string> = Promise.resolve('');

  static recognizeFile(context: common.UIAbilityContext, path: string): Promise<string> {
    const task: Promise<string> = CoreOcrService.queue.then(
      (): Promise<string> => CoreOcrService.run(context, path),
      (): Promise<string> => CoreOcrService.run(context, path)
    );
    CoreOcrService.queue = task.catch((): string => '');
    return task;
  }

  private static async run(context: common.UIAbilityContext, path: string): Promise<string> {
    let file: fs.File | null = null;
    let source: image.ImageSource | null = null;
    let pixelMap: image.PixelMap | null = null;
    try {
      if (!CoreOcrService.ready) {
        const ok: boolean = await textRecognition.init();
        if (!ok) {
          throw new Error('系统文字识别初始化失败');
        }
        CoreOcrService.ready = true;
      }
      file = fs.openSync(path, fs.OpenMode.READ_ONLY);
      source = image.createImageSource(file.fd);
      const options: image.DecodingOptions = {
        desiredPixelFormat: image.PixelMapFormat.RGBA_8888
      };
      pixelMap = await source.createPixelMap(options);
      const visionInfo: textRecognition.VisionInfo = { pixelMap };
      const cfg: textRecognition.TextRecognitionConfiguration = {
        isDirectionDetectionSupported: true
      };
      const result: textRecognition.TextRecognitionResult =
        await textRecognition.recognizeText(visionInfo, cfg);
      const json: string = JSON.stringify(result);
      hilog.info(DOMAIN, TAG, 'recognize ok chars=%{public}d', json.length);
      return json;
    } catch (err) {
      CoreOcrService.ready = false;
      hilog.error(DOMAIN, TAG, 'recognize failed: %{public}s', JSON.stringify(err));
      throw new Error('系统 OCR 不可用');
    } finally {
      if (pixelMap !== null) {
        try { await pixelMap.release(); } catch (err) { /* ignore */ }
      }
      if (source !== null) {
        try { await source.release(); } catch (err) { /* ignore */ }
      }
      if (file !== null) {
        try { fs.closeSync(file); } catch (err) { /* ignore */ }
      }
    }
  }

  static async release(): Promise<void> {
    if (CoreOcrService.ready) {
      CoreOcrService.ready = false;
      try { await textRecognition.release(); } catch (err) { /* ignore */ }
    }
  }
}
