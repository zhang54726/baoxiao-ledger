import { webview } from '@kit.ArkWeb';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

const DOMAIN = 0x0000;
const TAG = 'WebBackRouter';

/**
 * Routes HarmonyOS UIAbility back presses to the web page.
 * The page returns true for handled actions and false for the second
 * back press that exits the app.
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
      WebBackRouter.exit();
      return true;
    }
    try {
      ctrl.runJavaScript(
        "(function(){try{return window.__handleBack?String(window.__handleBack()):'false'}catch(e){return 'false'}})()",
        (err: BusinessError, result: string) => {
          if (err || !result || !result.includes('true')) {
            WebBackRouter.exit();
          }
        }
      );
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'handleBack failed: %{public}s', JSON.stringify(err));
      WebBackRouter.exit();
    }
    return true;
  }

  private static exit(): void {
    const action = WebBackRouter.exitAction;
    if (action !== null) {
      action();
    }
  }
}
