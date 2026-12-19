import AppKit

// LaunchServices makes the app responsible for its own privacy grants, as when opened in Finder.
// Keep the handle so Ctrl+C terminates only the instance started by this invocation.
let bundle = URL(fileURLWithPath: CommandLine.arguments[1])
let configuration = NSWorkspace.OpenConfiguration()
configuration.createsNewApplicationInstance = true
configuration.arguments = [CommandLine.arguments[2]]
configuration.environment = ProcessInfo.processInfo.environment.filter {
    $0.key == "COMER_HOME" || $0.key == "COMER_PLATFORM_URL"
}

var application: NSRunningApplication?
var observation: NSKeyValueObservation?
var stopping = false
let signals = [SIGINT, SIGTERM].map { number in
    signal(number, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
    source.setEventHandler {
        stopping = true
        application?.terminate()
    }
    source.resume()
    return source
}
NSWorkspace.shared.openApplication(at: bundle, configuration: configuration) { app, error in
    DispatchQueue.main.async {
        guard let app else {
            fputs("Could not launch Comer: \(error?.localizedDescription ?? bundle.path)\n", stderr)
            exit(1)
        }
        application = app
        observation = app.observe(\.isTerminated, options: [.initial, .new]) { instance, _ in
            if instance.isTerminated { exit(0) }
        }
        if stopping { app.terminate() }
    }
}
RunLoop.main.run()
