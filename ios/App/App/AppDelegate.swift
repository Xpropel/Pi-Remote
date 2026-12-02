import UIKit
import Capacitor

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?
    private weak var bridgeController: PiBridgeViewController?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let win = UIWindow(frame: UIScreen.main.bounds)
        win.backgroundColor = PiBridgeViewController.adaptiveCanvasColor
        let vc = PiBridgeViewController()
        self.bridgeController = vc
        win.rootViewController = vc
        win.makeKeyAndVisible()
        self.window = win
        #if DEBUG
        if let arg = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--pi-open-url=") }) {
            let raw = String(arg.dropFirst("--pi-open-url=".count))
            if let url = URL(string: raw) {
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
                    _ = ApplicationDelegateProxy.shared.application(application, open: url, options: [:])
                }
            }
        }
        #endif
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        bridgeController?.dismissKeyboardForBackground()
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        bridgeController?.dismissKeyboardForBackground()
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        bridgeController?.scheduleWebViewViewportResync()
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        bridgeController?.scheduleWebViewViewportResync()
    }

    func applicationWillTerminate(_ application: UIApplication) {}

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        return ApplicationDelegateProxy.shared.application(application, continue: userActivity, restorationHandler: restorationHandler)
    }
}
