import { webview } from '@kit.ArkWeb';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

const DOMAIN = 0x0000;
const TAG = 'WebBackRouter';

/**
 * Routes HarmonyOS UIAbility back presses to the web page.
 * Native never terminates the ability on a missing JS result; the page
 * explicitly calls ohosBaoxiao.exitApp() on the second main-screen back press.
 */
export class WebBackRouter {
  private static controller: webview.WebviewController | null = null;
  private static exitAction: (() => void) | null = null;

  static setExitAction(action: () => void): void {
    WebBackRouter.exitAction = action;
  }

  static setController(controller: webview.WebviewController): void {
    WebBackRouter.controller = controller;
  }

  static clearController(): void {
    WebBackRouter.controller = null;
  }

  static handleBack(): boolean {
    const ctrl = WebBackRouter.controller;
    if (ctrl === null) {
      return true;
    }
    try {
      ctrl.runJavaScript(
        "(function(){try{if(typeof window.__handleBack==='function'){window.__handleBack();}}catch(e){}})()",
        (err: BusinessError) => {
          if (err) {
            hilog.error(DOMAIN, TAG, 'runJavaScript failed: %{public}s', JSON.stringify(err));
          }
        }
      );
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'handleBack failed: %{public}s', JSON.stringify(err));
    }
    return true;
  }

  static requestExit(): void {
    WebBackRouter.exit();
  }

  private static exit(): void {
    const action = WebBackRouter.exitAction;
    if (action !== null) {
      action();
    }
  }
}
