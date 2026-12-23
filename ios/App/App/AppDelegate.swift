import UIKit
import Capacitor

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?
    fileprivate weak var bridgeController: PiBridgeViewController?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        return true
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }

    fileprivate func attach(window win: UIWindow, controller vc: PiBridgeViewController) {
        self.window = win
        self.bridgeController = vc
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

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    private var appDelegate: AppDelegate? {
        UIApplication.shared.delegate as? AppDelegate
    }

    private func openURLOptions(from contextOptions: UIScene.OpenURLOptions) -> [UIApplication.OpenURLOptionsKey: Any] {
        var options: [UIApplication.OpenURLOptionsKey: Any] = [
            .openInPlace: contextOptions.openInPlace,
        ]
        if let sourceApplication = contextOptions.sourceApplication {
            options[.sourceApplication] = sourceApplication
        }
        return options
    }

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let win = UIWindow(windowScene: windowScene)
        win.backgroundColor = PiBridgeViewController.adaptiveCanvasColor
        let vc = PiBridgeViewController()
        win.rootViewController = vc
        win.makeKeyAndVisible()
        self.window = win
        appDelegate?.attach(window: win, controller: vc)

        for context in connectionOptions.urlContexts {
            _ = ApplicationDelegateProxy.shared.application(
                UIApplication.shared,
                open: context.url,
                options: openURLOptions(from: context.options)
            )
        }
        for activity in connectionOptions.userActivities {
            _ = ApplicationDelegateProxy.shared.application(
                UIApplication.shared,
                continue: activity,
                restorationHandler: { _ in }
            )
        }
        #if DEBUG
        if let arg = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--pi-open-url=") }) {
            let raw = String(arg.dropFirst("--pi-open-url=".count))
            if let url = URL(string: raw) {
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
                    _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, open: url, options: [:])
                }
            }
        }
        #endif
    }

    func sceneWillResignActive(_ scene: UIScene) {
        appDelegate?.bridgeController?.dismissKeyboardForBackground()
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        appDelegate?.bridgeController?.dismissKeyboardForBackground()
    }

    func sceneWillEnterForeground(_ scene: UIScene) {
        appDelegate?.bridgeController?.scheduleWebViewViewportResync()
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        appDelegate?.bridgeController?.scheduleWebViewViewportResync()
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        for context in URLContexts {
            _ = ApplicationDelegateProxy.shared.application(
                UIApplication.shared,
                open: context.url,
                options: openURLOptions(from: context.options)
            )
        }
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, continue: userActivity, restorationHandler: { _ in })
    }
}
