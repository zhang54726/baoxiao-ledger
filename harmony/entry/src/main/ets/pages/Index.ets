import { common } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { camera, cameraPicker } from '@kit.CameraKit';
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { picker } from '@kit.CoreFileKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { BaoxiaoBridge } from '../common/BaoxiaoBridge';
import { WebBackRouter } from '../common/WebBackRouter';

const DOMAIN = 0x0000;
const TAG = 'BaoxiaoIndex';
const APP_URL = 'https://baoxiao.local/index.html';
const APP_HOST = 'https://baoxiao.local';

@Entry
@Component
struct Index {
  private controller: webview.WebviewController = new webview.WebviewController();
  private bridge: BaoxiaoBridge = new BaoxiaoBridge();
  private abilityContext: common.UIAbilityContext | null = null;
  @State pageError: string = '';

  aboutToAppear(): void {
    try {
      const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
      this.abilityContext = ctx;
      this.bridge.init(ctx, this.controller);
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'aboutToAppear failed: %{public}s', JSON.stringify(err));
    }
  }

  aboutToDisappear(): void {
    WebBackRouter.clearController();
    try {
      this.controller.deleteJavaScriptRegister('ohosBaoxiao');
    } catch (err) {
    }
  }

  onBackPress(): boolean {
    // 页面级返回拦截：消费返回事件并保持前台（UIAbility.onBackPressed 返回 true 只会退到后台）
    return WebBackRouter.handleBack();
  }

  private mimeOf(path: string): string {
    const lower = path.toLowerCase();
    if (lower.endsWith('.html') || lower.endsWith('.htm')) {
      return 'text/html';
    }
    if (lower.endsWith('.js') || lower.endsWith('.mjs')) {
      return 'text/javascript';
    }
    if (lower.endsWith('.css')) {
      return 'text/css';
    }
    if (lower.endsWith('.json')) {
      return 'application/json';
    }
    if (lower.endsWith('.png')) {
      return 'image/png';
    }
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
      return 'image/jpeg';
    }
    if (lower.endsWith('.svg')) {
      return 'image/svg+xml';
    }
    if (lower.endsWith('.wasm')) {
      return 'application/wasm';
    }
    if (lower.endsWith('.txt')) {
      return 'text/plain';
    }
    if (lower.endsWith('.xlsx')) {
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    }
    if (lower.endsWith('.pdf')) {
      return 'application/pdf';
    }
    return 'application/octet-stream';
  }

  private notFoundResponse(): WebResourceResponse {
    const response = new WebResourceResponse();
    response.setResponseData('<!doctype html><html><head><meta charset="utf-8"><title>404</title></head><body>Not Found</body></html>');
    response.setResponseEncoding('utf-8');
    response.setResponseMimeType('text/html');
    response.setResponseCode(404);
    response.setReasonMessage('Not Found');
    response.setResponseIsReady(true);
    return response;
  }

  private interceptRequest(event: OnInterceptRequestEvent): WebResourceResponse | null {
    const url = event.request.getRequestUrl();
    if (!url.startsWith(APP_HOST + '/')) {
      // 本地资源/图片预览（data:、blob:）交回 ArkWeb 自行加载；
      // 之前这里统一回 404，导致 <img src="data:..."> 和大图预览全部被拦截成破图。
      const low = url.toLowerCase();
      if (low.startsWith('data:') || low.startsWith('blob:') || low.startsWith('about:')) {
        return null;
      }
      return this.notFoundResponse();
    }
    let path = url.substring(APP_HOST.length);
    const q = path.indexOf('?');
    if (q >= 0) {
      path = path.substring(0, q);
    }
    const h = path.indexOf('#');
    if (h >= 0) {
      path = path.substring(0, h);
    }
    if (path.length === 0 || path === '/') {
      path = '/index.html';
    }
    if (path.startsWith('/__preview/')) {
      const token = path.substring('/__preview/'.length);
      if (token.length === 0 || token.includes('/') || token.includes('\\') || token.includes('..')) {
        return this.notFoundResponse();
      }
      const data = this.bridge.getPreviewData(token);
      if (data === null) {
        return this.notFoundResponse();
      }
      const response = new WebResourceResponse();
      response.setResponseData(data);
      response.setResponseEncoding('utf-8');
      response.setResponseMimeType(this.bridge.getPreviewMime(token));
      response.setResponseCode(200);
      response.setReasonMessage('OK');
      const previewHeaders: Array<Header> = [
        { headerKey: 'Cache-Control', headerValue: 'no-store' },
        { headerKey: 'X-Content-Type-Options', headerValue: 'nosniff' }
      ];
      response.setResponseHeader(previewHeaders);
      response.setResponseIsReady(true);
      return response;
    }
    if (!path.startsWith('/') || path.includes('..') || path.includes('\\')) {
      return this.notFoundResponse();
    }
    let decoded = path;
    try {
      decoded = decodeURIComponent(path);
    } catch (err) {
      return this.notFoundResponse();
    }
    if (decoded.includes('..') || decoded.includes('\\')) {
      return this.notFoundResponse();
    }
    const ctx = this.abilityContext;
    if (ctx === null) {
      return this.notFoundResponse();
    }
    try {
      const rawPath = 'www' + decoded;
      const bytes: Uint8Array = ctx.resourceManager.getRawFileContentSync(rawPath);
      const response = new WebResourceResponse();
      response.setResponseData(bytes.buffer as ArrayBuffer);
      response.setResponseEncoding('utf-8');
      response.setResponseMimeType(this.mimeOf(decoded));
      response.setResponseCode(200);
      response.setReasonMessage('OK');
      const headers: Array<Header> = [
        { headerKey: 'Cache-Control', headerValue: 'no-cache' },
        { headerKey: 'X-Content-Type-Options', headerValue: 'nosniff' }
      ];
      response.setResponseHeader(headers);
      response.setResponseIsReady(true);
      return response;
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'rawfile missing: %{public}s', decoded);
      return this.notFoundResponse();
    }
  }

  private onSelectFile(event: OnShowFileSelectorEvent): boolean {
    this.pickBySelector(event).catch((err: BusinessError) => {
      hilog.error(DOMAIN, TAG, 'pickBySelector failed: %{public}s', JSON.stringify(err));
      try {
        event.result.handleFileList([]);
      } catch (inner) {
      }
    });
    return true;
  }

  private async pickBySelector(event: OnShowFileSelectorEvent): Promise<void> {
    const ctx = this.abilityContext;
    if (ctx === null) {
      event.result.handleFileList([]);
      return;
    }
    const selector = event.fileSelector;
    if (selector.isCapture()) {
      const profile: cameraPicker.PickerProfile = {
        cameraPosition: camera.CameraPosition.CAMERA_POSITION_BACK
      };
      const mediaTypes: Array<cameraPicker.PickerMediaType> = [cameraPicker.PickerMediaType.PHOTO];
      const picked: cameraPicker.PickerResult = await cameraPicker.pick(ctx, mediaTypes, profile);
      if (picked && picked.resultUri) {
        event.result.handleFileList([picked.resultUri]);
      } else {
        event.result.handleFileList([]);
      }
      return;
    }
    const combined = (selector.getMimeTypes().join(',') + ',' + selector.getAcceptType().join(',')).toLowerCase();
    if (combined.includes('pdf')) {
      const options = new picker.DocumentSelectOptions();
      const filters: Array<string> = ['PDF 文件|.pdf'];
      options.fileSuffixFilters = filters;
      options.maxSelectNumber = 50;
      const docPicker = new picker.DocumentViewPicker(ctx);
      const uris: Array<string> = await docPicker.select(options);
      event.result.handleFileList(uris);
      return;
    }
    if (combined.includes('json') || combined.includes('zip')) {
      const options = new picker.DocumentSelectOptions();
      const filters: Array<string> = ['数据包|.zip,.json'];
      options.fileSuffixFilters = filters;
      options.maxSelectNumber = 1;
      const docPicker = new picker.DocumentViewPicker(ctx);
      const uris: Array<string> = await docPicker.select(options);
      event.result.handleFileList(uris);
      return;
    }
    const options = new photoAccessHelper.PhotoSelectOptions();
    options.MIMEType = photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE;
    options.maxSelectNumber = 50;
    const photoPicker = new photoAccessHelper.PhotoViewPicker();
    try {
      const result: photoAccessHelper.PhotoSelectResult = await photoPicker.select(options);
      event.result.handleFileList(result.photoUris);
    } catch (err) {
      const error = err as BusinessError;
      hilog.error(DOMAIN, TAG, 'photoPicker.select failed: code=%{public}d, message=%{public}s',
        error.code, error.message);
      try {
        event.result.handleFileList([]);
      } catch (inner) {
      }
    }
  }

  build() {
    Stack({ alignContent: Alignment.Center }) {
      Web({ src: APP_URL, controller: this.controller })
        .width('100%')
        .height('100%')
        .javaScriptAccess(true)
        .fileAccess(true)
        .domStorageAccess(true)
        .databaseAccess(true)
        // 必须允许图片加载：官方默认 true；false 会连原生同源 https 托管的预览图、data:/blob: 缩略图一起拦截
        .onlineImageAccess(true)
        .zoomAccess(false)
        .overScrollMode(OverScrollMode.NEVER)
        .javaScriptProxy({
          object: this.bridge,
          name: 'ohosBaoxiao',
          methodList: ['beginSave', 'appendChunk', 'finishSave', 'cancelSave', 'exitApp',
            'beginOcr', 'appendOcrChunk', 'finishOcr', 'cancelOcr',
            'beginPreview', 'appendPreviewChunk', 'cancelPreview'],
          controller: this.controller
        })
        .onInterceptRequest((event: OnInterceptRequestEvent): WebResourceResponse | null => {
          return this.interceptRequest(event);
        })
        .onShowFileSelector((event: OnShowFileSelectorEvent): boolean => {
          return this.onSelectFile(event);
        })
        .onPageEnd((event: OnPageEndEvent) => {
          hilog.info(DOMAIN, TAG, 'pageEnd: %{public}s', event.url);
          this.pageError = '';
          WebBackRouter.setController(this.controller);
        })
        .onErrorReceive((event: OnErrorReceiveEvent) => {
          if (event.request.isMainFrame()) {
            const info = event.error.getErrorInfo();
            hilog.error(DOMAIN, TAG, 'main frame error: %{public}s', info);
            this.pageError = '页面加载失败：' + info;
          }
        })
      if (this.pageError.length > 0) {
        Text(this.pageError)
          .fontSize(14)
          .fontColor('#A11A1A')
          .backgroundColor('#FFF3F3')
          .padding(12)
          .borderRadius(8)
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#F4F5F7')
  }
}
