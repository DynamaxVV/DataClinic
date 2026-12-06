import Cocoa
import Darwin
import UniformTypeIdentifiers
import WebKit

// MARK: - Loopback URL Parsing & Containment

private enum StudioOriginGuard {
    static let listeningPattern = #"DataClinic Local Studio listening on (http://127\.0\.0\.1:\d+)"#

    static func parseListeningURL(from line: String) -> URL? {
        guard let regex = try? NSRegularExpression(pattern: listeningPattern) else {
            return nil
        }
        let range = NSRange(line.startIndex..<line.endIndex, in: line)
        guard let match = regex.firstMatch(in: line, range: range),
              match.numberOfRanges >= 2,
              let urlRange = Range(match.range(at: 1), in: line) else {
            return nil
        }
        let candidate = String(line[urlRange])
        guard let url = URL(string: candidate),
              url.scheme == "http",
              url.host == "127.0.0.1",
              let port = url.port,
              (1...65535).contains(port) else {
            return nil
        }
        return url
    }

    static func isAllowedURL(_ url: URL, boundPort: Int?) -> Bool {
        if url.absoluteString == "about:blank" {
            return true
        }
        guard let scheme = url.scheme?.lowercased() else {
            return false
        }
        if scheme == "blob" || scheme == "data" {
            return true
        }
        if scheme == "http",
           url.host == "127.0.0.1",
           let expectedPort = boundPort,
           url.port == expectedPort {
            return true
        }
        return false
    }
}

// MARK: - Repository & Node Binary Discovery

private enum RepoDiscovery {
    static let userDefaultsKey = "DataClinicRepoRoot"

    static func isValidRepoRoot(_ url: URL) -> Bool {
        let fm = FileManager.default
        let pkgURL = url.appendingPathComponent("package.json")
        let cliURL = url.appendingPathComponent("src/cli.ts")
        guard fm.fileExists(atPath: pkgURL.path),
              fm.fileExists(atPath: cliURL.path),
              let data = try? Data(contentsOf: pkgURL),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let name = json["name"] as? String else {
            return false
        }
        return name == "dataclinic"
    }

    static func discoverRepoRoot() -> URL? {
        // 1. Explicit environment override
        if let envRoot = ProcessInfo.processInfo.environment["DATACLINIC_ROOT"],
           !envRoot.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let candidate = URL(fileURLWithPath: envRoot, isDirectory: true).standardizedFileURL
            if isValidRepoRoot(candidate) {
                return candidate
            }
        }

        // 2. Walk upward from the .app bundle location (e.g. dist/DataClinic.app -> repo root)
        var cursor = Bundle.main.bundleURL.resolvingSymlinksInPath().deletingLastPathComponent()
        var visited = Set<String>()
        while !visited.contains(cursor.path) {
            visited.insert(cursor.path)
            if isValidRepoRoot(cursor) {
                return cursor
            }
            let parent = cursor.deletingLastPathComponent()
            if parent.path == cursor.path {
                break
            }
            cursor = parent
        }

        // 3. Optional Info.plist build-time key (only inside local dist/ bundle)
        if let plistRoot = Bundle.main.object(forInfoDictionaryKey: "DataClinicRepoRoot") as? String,
           !plistRoot.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let candidate = URL(fileURLWithPath: plistRoot, isDirectory: true).standardizedFileURL
            if isValidRepoRoot(candidate) {
                return candidate
            }
        }

        // 4. Previously chosen directory persisted in UserDefaults
        if let saved = UserDefaults.standard.string(forKey: userDefaultsKey),
           !saved.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let candidate = URL(fileURLWithPath: saved, isDirectory: true).standardizedFileURL
            if isValidRepoRoot(candidate) {
                return candidate
            }
        }

        return nil
    }

    static func persistRepoRoot(_ url: URL) {
        UserDefaults.standard.set(url.standardizedFileURL.path, forKey: userDefaultsKey)
    }

    static func promptForRepoRoot(parentWindow: NSWindow?, completion: @escaping (URL?) -> Void) {
        let panel = NSOpenPanel()
        panel.title = "选择 DataClinic 项目目录"
        panel.message = "请选择包含 package.json 与 src/cli.ts 的 DataClinic 根目录"
        panel.prompt = "选择目录"
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = false

        let handleSelection: (NSApplication.ModalResponse) -> Void = { response in
            guard response == .OK, let chosen = panel.url else {
                completion(nil)
                return
            }
            let normalized = chosen.standardizedFileURL
            if isValidRepoRoot(normalized) {
                persistRepoRoot(normalized)
                completion(normalized)
            } else {
                let alert = NSAlert()
                alert.alertStyle = .warning
                alert.messageText = "目录校验未通过"
                alert.informativeText = "所选目录未找到有效的 DataClinic package.json（name=\"dataclinic\"）或 src/cli.ts。"
                alert.addButton(withTitle: "重新选择")
                alert.addButton(withTitle: "取消")
                if alert.runModal() == .alertFirstButtonReturn {
                    promptForRepoRoot(parentWindow: parentWindow, completion: completion)
                } else {
                    completion(nil)
                }
            }
        }

        if let window = parentWindow {
            panel.beginSheetModal(for: window, completionHandler: handleSelection)
        } else {
            handleSelection(panel.runModal())
        }
    }
}

private enum NodeDiscovery {
    private static func isExecutable(_ path: String) -> Bool {
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: path, isDirectory: &isDir), !isDir.boolValue else {
            return false
        }
        return FileManager.default.isExecutableFile(atPath: path)
    }

    private static func parseSemver(_ raw: String) -> [Int] {
        let trimmed = raw.hasPrefix("v") || raw.hasPrefix("V") ? String(raw.dropFirst()) : raw
        let core = trimmed.split(separator: "-", maxSplits: 1).first.map(String.init) ?? trimmed
        return core.split(separator: ".").map { Int($0) ?? 0 }
    }

    private static func compareSemverDescending(_ lhs: String, _ rhs: String) -> Bool {
        let a = parseSemver(lhs)
        let b = parseSemver(rhs)
        let count = max(a.count, b.count)
        for i in 0..<count {
            let av = i < a.count ? a[i] : 0
            let bv = i < b.count ? b[i] : 0
            if av != bv {
                return av > bv
            }
        }
        return lhs > rhs
    }

    private static func latestVersionedNode(under baseDir: URL, relativeBinary: String) -> String? {
        guard let entries = try? FileManager.default.contentsOfDirectory(atPath: baseDir.path) else {
            return nil
        }
        let sorted = entries.sorted(by: compareSemverDescending)
        for entry in sorted {
            let candidate = baseDir
                .appendingPathComponent(entry, isDirectory: true)
                .appendingPathComponent(relativeBinary)
                .path
            if isExecutable(candidate) {
                return candidate
            }
        }
        return nil
    }

    private static func probeViaLoginShell() -> String? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/zsh")
        process.arguments = ["-lc", "command -v node"]
        let outPipe = Pipe()
        process.standardOutput = outPipe
        process.standardError = Pipe()
        process.standardInput = FileHandle.nullDevice

        do {
            try process.run()
        } catch {
            return nil
        }

        let deadline = Date().addingTimeInterval(3.0)
        while process.isRunning && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.05)
        }
        if process.isRunning {
            process.terminate()
            return nil
        }
        guard process.terminationStatus == 0 else {
            return nil
        }
        let data = outPipe.fileHandleForReading.readDataToEndOfFile()
        guard let output = String(data: data, encoding: .utf8) else {
            return nil
        }
        for line in output.split(whereSeparator: \.isNewline).reversed() {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.hasPrefix("/"), isExecutable(trimmed) {
                return trimmed
            }
        }
        return nil
    }

    static func discoverNodeBinary() -> String? {
        if let envBin = ProcessInfo.processInfo.environment["DATACLINIC_NODE_BIN"],
           !envBin.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           isExecutable(envBin) {
            return envBin
        }

        let directCandidates = [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
        ]
        for path in directCandidates where isExecutable(path) {
            return path
        }

        let home = FileManager.default.homeDirectoryForCurrentUser

        // nvm (~/.nvm/versions/node/*/bin/node)
        if let nvmNode = latestVersionedNode(
            under: home.appendingPathComponent(".nvm/versions/node", isDirectory: true),
            relativeBinary: "bin/node"
        ) {
            return nvmNode
        }

        // fnm (~/.fnm/node-versions/*/installation/bin/node & ~/Library/Application Support/fnm/...)
        let fnmDirs = [
            home.appendingPathComponent(".fnm/node-versions", isDirectory: true),
            home.appendingPathComponent("Library/Application Support/fnm/node-versions", isDirectory: true),
        ]
        for dir in fnmDirs {
            if let fnmNode = latestVersionedNode(under: dir, relativeBinary: "installation/bin/node") {
                return fnmNode
            }
        }

        // Volta (~/.volta/bin/node)
        let voltaNode = home.appendingPathComponent(".volta/bin/node").path
        if isExecutable(voltaNode) {
            return voltaNode
        }

        // Login shell fallback
        return probeViaLoginShell()
    }
}

// MARK: - Studio Process Lifecycle Manager (Isolated Process Group)

private final class StudioProcessManager {
    private let queue = DispatchQueue(label: "io.dataclinic.studio.process")
    private var childPid: pid_t = 0
    private var stdoutReadFD: Int32 = -1
    private var stderrReadFD: Int32 = -1
    private var stdoutSource: DispatchSourceRead?
    private var stderrSource: DispatchSourceRead?
    private var exitSource: DispatchSourceProcess?
    private var bootTimer: DispatchSourceTimer?

    private var stdoutBuffer = ""
    private var stderrBuffer = ""
    private var logRing: [String] = []
    private let maxLogLines = 80
    private var isStopping = false
    private var readyDelivered = false

    var onReady: ((URL) -> Void)?
    var onFailure: ((String, String) -> Void)?

    func start(nodeBinary: String, repoRoot: URL) {
        stop()

        queue.sync {
            isStopping = false
            readyDelivered = false
            stdoutBuffer = ""
            stderrBuffer = ""
            logRing.removeAll()
        }

        var stdoutPipe: [Int32] = [-1, -1]
        var stderrPipe: [Int32] = [-1, -1]
        guard pipe(&stdoutPipe) == 0 else {
            notifyFailure("无法创建标准输出管道（errno=\(errno)）")
            return
        }
        guard pipe(&stderrPipe) == 0 else {
            close(stdoutPipe[0])
            close(stdoutPipe[1])
            notifyFailure("无法创建错误输出管道（errno=\(errno)）")
            return
        }

        let devNullFD = open("/dev/null", O_RDONLY)

        var fileActions: posix_spawn_file_actions_t?
        posix_spawn_file_actions_init(&fileActions)
        defer { posix_spawn_file_actions_destroy(&fileActions) }

        if devNullFD >= 0 {
            posix_spawn_file_actions_adddup2(&fileActions, devNullFD, STDIN_FILENO)
            posix_spawn_file_actions_addclose(&fileActions, devNullFD)
        }
        posix_spawn_file_actions_adddup2(&fileActions, stdoutPipe[1], STDOUT_FILENO)
        posix_spawn_file_actions_adddup2(&fileActions, stderrPipe[1], STDERR_FILENO)
        posix_spawn_file_actions_addclose(&fileActions, stdoutPipe[0])
        posix_spawn_file_actions_addclose(&fileActions, stdoutPipe[1])
        posix_spawn_file_actions_addclose(&fileActions, stderrPipe[0])
        posix_spawn_file_actions_addclose(&fileActions, stderrPipe[1])

        if #available(macOS 26.0, *) {
            posix_spawn_file_actions_addchdir(&fileActions, repoRoot.path)
        } else {
            posix_spawn_file_actions_addchdir_np(&fileActions, repoRoot.path)
        }

        var spawnAttr: posix_spawnattr_t?
        posix_spawnattr_init(&spawnAttr)
        defer { posix_spawnattr_destroy(&spawnAttr) }

        // Place Node (and any tsx/esbuild worker children) in a dedicated process group
        // so termination sends SIGTERM/SIGKILL to -pid with zero orphan processes.
        let flags = Int16(POSIX_SPAWN_SETPGROUP)
        posix_spawnattr_setflags(&spawnAttr, flags)
        posix_spawnattr_setpgroup(&spawnAttr, 0)

        let args = [
            nodeBinary,
            "--no-warnings",
            "--import",
            "tsx/esm",
            "src/cli.ts",
            "studio",
            "--port",
            "0",
            "--host",
            "127.0.0.1",
        ]

        let envDict = buildEnvironment(nodeBinary: nodeBinary)
        let envStrings = envDict.map { "\($0.key)=\($0.value)" }

        let cArgs: [UnsafeMutablePointer<CChar>?] = args.map { strdup($0) } + [nil]
        let cEnv: [UnsafeMutablePointer<CChar>?] = envStrings.map { strdup($0) } + [nil]
        defer {
            for ptr in cArgs where ptr != nil { free(ptr) }
            for ptr in cEnv where ptr != nil { free(ptr) }
        }

        var pid: pid_t = 0
        let spawnResult = posix_spawn(&pid, nodeBinary, &fileActions, &spawnAttr, cArgs, cEnv)

        if devNullFD >= 0 {
            close(devNullFD)
        }
        close(stdoutPipe[1])
        close(stderrPipe[1])

        guard spawnResult == 0, pid > 0 else {
            close(stdoutPipe[0])
            close(stderrPipe[0])
            let reason = String(cString: strerror(spawnResult))
            notifyFailure("启动 Node 后端失败：\(reason)（code=\(spawnResult)）")
            return
        }

        queue.async { [weak self] in
            guard let self else { return }
            self.childPid = pid
            self.stdoutReadFD = stdoutPipe[0]
            self.stderrReadFD = stderrPipe[0]
            self.configureNonBlocking(stdoutPipe[0])
            self.configureNonBlocking(stderrPipe[0])

            self.stdoutSource = self.makePipeReader(fd: stdoutPipe[0], isStdout: true)
            self.stderrSource = self.makePipeReader(fd: stderrPipe[0], isStdout: false)
            self.stdoutSource?.resume()
            self.stderrSource?.resume()

            let exitSrc = DispatchSource.makeProcessSource(
                identifier: pid,
                eventMask: .exit,
                queue: self.queue
            )
            exitSrc.setEventHandler { [weak self] in
                self?.handleProcessExit(expectedPid: pid)
            }
            self.exitSource = exitSrc
            exitSrc.resume()

            let timer = DispatchSource.makeTimerSource(queue: self.queue)
            timer.schedule(deadline: .now() + .seconds(30))
            timer.setEventHandler { [weak self] in
                guard let self, !self.readyDelivered, !self.isStopping else { return }
                let logs = self.snapshotLogs()
                self.terminateProcessGroupLocked()
                self.deliverFailure("Studio 启动超时（30 秒未就绪）", logs: logs)
            }
            self.bootTimer = timer
            timer.resume()
        }
    }

    func stop() {
        queue.sync {
            isStopping = true
            bootTimer?.cancel()
            bootTimer = nil
            terminateProcessGroupLocked()
            teardownSourcesLocked()
        }
    }

    private func buildEnvironment(nodeBinary: String) -> [String: String] {
        var env = ProcessInfo.processInfo.environment
        let nodeDir = URL(fileURLWithPath: nodeBinary).deletingLastPathComponent().path
        let existingPath = env["PATH"] ?? ""
        let pathSegments = [nodeDir, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
            + existingPath.split(separator: ":").map(String.init)
        var deduped: [String] = []
        for seg in pathSegments where !seg.isEmpty && !deduped.contains(seg) {
            deduped.append(seg)
        }
        env["PATH"] = deduped.joined(separator: ":")
        env["NO_COLOR"] = "1"

        if env["CRAFT_CACHE_ROOT"] == nil || env["CRAFT_CACHE_ROOT"]?.isEmpty == true {
            var isDir: ObjCBool = false
            if FileManager.default.fileExists(atPath: "/Volumes/E/cache", isDirectory: &isDir), isDir.boolValue {
                env["CRAFT_CACHE_ROOT"] = "/Volumes/E/cache"
            }
        }
        return env
    }

    private func configureNonBlocking(_ fd: Int32) {
        let flags = fcntl(fd, F_GETFL)
        if flags >= 0 {
            _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)
        }
    }

    private func makePipeReader(fd: Int32, isStdout: Bool) -> DispatchSourceRead {
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        source.setEventHandler { [weak self] in
            self?.drainPipeLocked(fd: fd, isStdout: isStdout, source: source)
        }
        source.setCancelHandler {
            close(fd)
        }
        return source
    }

    private func drainPipeLocked(fd: Int32, isStdout: Bool, source: DispatchSourceRead) {
        var buffer = [UInt8](repeating: 0, count: 4096)
        while true {
            let count = read(fd, &buffer, buffer.count)
            if count > 0 {
                let text = String(decoding: buffer[0..<count], as: UTF8.self)
                consumeChunkLocked(text, isStdout: isStdout)
            } else if count == 0 {
                flushTrailingBufferLocked(isStdout: isStdout)
                source.cancel()
                if isStdout {
                    stdoutSource = nil
                    stdoutReadFD = -1
                } else {
                    stderrSource = nil
                    stderrReadFD = -1
                }
                break
            } else {
                if errno == EAGAIN || errno == EWOULDBLOCK {
                    break
                }
                source.cancel()
                if isStdout {
                    stdoutSource = nil
                    stdoutReadFD = -1
                } else {
                    stderrSource = nil
                    stderrReadFD = -1
                }
                break
            }
        }
    }

    private func consumeChunkLocked(_ chunk: String, isStdout: Bool) {
        if isStdout {
            stdoutBuffer.append(chunk)
            while let nlRange = stdoutBuffer.range(of: "\n") {
                let line = String(stdoutBuffer[..<nlRange.lowerBound])
                    .trimmingCharacters(in: CharacterSet(charactersIn: "\r"))
                stdoutBuffer.removeSubrange(..<nlRange.upperBound)
                handleLogLineLocked(line, isStdout: true)
            }
        } else {
            stderrBuffer.append(chunk)
            while let nlRange = stderrBuffer.range(of: "\n") {
                let line = String(stderrBuffer[..<nlRange.lowerBound])
                    .trimmingCharacters(in: CharacterSet(charactersIn: "\r"))
                stderrBuffer.removeSubrange(..<nlRange.upperBound)
                handleLogLineLocked(line, isStdout: false)
            }
        }
    }

    private func flushTrailingBufferLocked(isStdout: Bool) {
        if isStdout, !stdoutBuffer.isEmpty {
            let line = stdoutBuffer.trimmingCharacters(in: .newlines)
            stdoutBuffer = ""
            if !line.isEmpty { handleLogLineLocked(line, isStdout: true) }
        } else if !isStdout, !stderrBuffer.isEmpty {
            let line = stderrBuffer.trimmingCharacters(in: .newlines)
            stderrBuffer = ""
            if !line.isEmpty { handleLogLineLocked(line, isStdout: false) }
        }
    }

    private func handleLogLineLocked(_ line: String, isStdout: Bool) {
        if !line.isEmpty {
            let prefix = isStdout ? "[stdout]" : "[stderr]"
            logRing.append("\(prefix) \(line)")
            if logRing.count > maxLogLines {
                logRing.removeFirst(logRing.count - maxLogLines)
            }
        }
        if isStdout, !readyDelivered, let url = StudioOriginGuard.parseListeningURL(from: line) {
            readyDelivered = true
            bootTimer?.cancel()
            bootTimer = nil
            let callback = onReady
            DispatchQueue.main.async {
                callback?(url)
            }
        }
    }

    private func handleProcessExit(expectedPid: pid_t) {
        guard childPid == expectedPid else { return }
        var status: Int32 = 0
        _ = waitpid(expectedPid, &status, WNOHANG)
        childPid = 0
        bootTimer?.cancel()
        bootTimer = nil
        exitSource?.cancel()
        exitSource = nil

        // Drain any remaining buffered pipe output before reporting failure.
        if let outSrc = stdoutSource, stdoutReadFD >= 0 {
            drainPipeLocked(fd: stdoutReadFD, isStdout: true, source: outSrc)
        }
        if let errSrc = stderrSource, stderrReadFD >= 0 {
            drainPipeLocked(fd: stderrReadFD, isStdout: false, source: errSrc)
        }

        guard !isStopping else { return }

        let exitDesc: String
        if (status & 0x7f) == 0 {
            let code = (status >> 8) & 0xff
            exitDesc = "退出码 \(code)"
        } else {
            let sig = status & 0x7f
            exitDesc = "收到信号 \(sig)"
        }
        let reason = readyDelivered
            ? "Studio 本地引擎意外退出（\(exitDesc)）"
            : "Studio 本地引擎启动失败（\(exitDesc)）"
        deliverFailure(reason, logs: snapshotLogs())
    }

    private func terminateProcessGroupLocked() {
        let pid = childPid
        guard pid > 0 else { return }
        childPid = 0

        // Send SIGTERM to the entire isolated process group (-pid).
        _ = kill(-pid, SIGTERM)

        var status: Int32 = 0
        let deadline = Date().addingTimeInterval(1.5)
        var reaped = false
        while Date() < deadline {
            let result = waitpid(pid, &status, WNOHANG)
            if result == pid || (result == -1 && errno == ECHILD) {
                reaped = true
                break
            }
            usleep(25_000)
        }

        if !reaped {
            _ = kill(-pid, SIGKILL)
            _ = waitpid(pid, &status, 0)
        } else if kill(-pid, 0) == 0 {
            _ = kill(-pid, SIGKILL)
        }
    }

    private func teardownSourcesLocked() {
        exitSource?.cancel()
        exitSource = nil
        stdoutSource?.cancel()
        stdoutSource = nil
        stderrSource?.cancel()
        stderrSource = nil
        stdoutReadFD = -1
        stderrReadFD = -1
    }

    private func snapshotLogs() -> String {
        if logRing.isEmpty {
            return "（无额外日志输出）"
        }
        return logRing.joined(separator: "\n")
    }

    private func notifyFailure(_ message: String) {
        let logs = queue.sync { snapshotLogs() }
        deliverFailure(message, logs: logs)
    }

    private func deliverFailure(_ message: String, logs: String) {
        let callback = onFailure
        DispatchQueue.main.async {
            callback?(message, logs)
        }
    }
}

// MARK: - Swiss-Clinical Colors

private enum ClinicalPalette {
    static func adaptive(light: NSColor, dark: NSColor) -> NSColor {
        NSColor(name: nil) { appearance in
            let match = appearance.bestMatch(from: [.darkAqua, .aqua])
            return match == .darkAqua ? dark : light
        }
    }

    static let background = adaptive(
        light: NSColor(srgbRed: 247 / 255, green: 248 / 255, blue: 250 / 255, alpha: 1),
        dark: NSColor(srgbRed: 11 / 255, green: 15 / 255, blue: 20 / 255, alpha: 1)
    )
    static let surface = adaptive(
        light: NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 1),
        dark: NSColor(srgbRed: 18 / 255, green: 24 / 255, blue: 32 / 255, alpha: 1)
    )
    static let surfaceAlt = adaptive(
        light: NSColor(srgbRed: 241 / 255, green: 244 / 255, blue: 247 / 255, alpha: 1),
        dark: NSColor(srgbRed: 26 / 255, green: 34 / 255, blue: 45 / 255, alpha: 1)
    )
    static let border = adaptive(
        light: NSColor(srgbRed: 217 / 255, green: 224 / 255, blue: 232 / 255, alpha: 1),
        dark: NSColor(srgbRed: 40 / 255, green: 51 / 255, blue: 66 / 255, alpha: 1)
    )
    static let foreground = adaptive(
        light: NSColor(srgbRed: 15 / 255, green: 23 / 255, blue: 42 / 255, alpha: 1),
        dark: NSColor(srgbRed: 236 / 255, green: 241 / 255, blue: 246 / 255, alpha: 1)
    )
    static let muted = adaptive(
        light: NSColor(srgbRed: 71 / 255, green: 85 / 255, blue: 105 / 255, alpha: 1),
        dark: NSColor(srgbRed: 154 / 255, green: 168 / 255, blue: 186 / 255, alpha: 1)
    )
    static let primary = adaptive(
        light: NSColor(srgbRed: 13 / 255, green: 115 / 255, blue: 119 / 255, alpha: 1),
        dark: NSColor(srgbRed: 14 / 255, green: 138 / 255, blue: 142 / 255, alpha: 1)
    )
    static let danger = adaptive(
        light: NSColor(srgbRed: 185 / 255, green: 28 / 255, blue: 28 / 255, alpha: 1),
        dark: NSColor(srgbRed: 248 / 255, green: 113 / 255, blue: 113 / 255, alpha: 1)
    )
}

// MARK: - Native Swiss-Clinical Splash View

private final class SplashView: NSView {
    private let cardView = NSView()
    private let iconView = NSImageView()
    private let titleLabel = NSTextField(labelWithString: "DataClinic 数诊")
    private let subtitleLabel = NSTextField(labelWithString: "本地可信数据闸门工作台")
    private let spinner = NSProgressIndicator()
    private let statusLabel = NSTextField(labelWithString: "正在启动本地 Studio 引擎…")

    private let errorStack = NSStackView()
    private let errorSummaryLabel = NSTextField(wrappingLabelWithString: "")
    private let logScrollView = NSScrollView()
    private let logTextView = NSTextView()
    private let retryButton = NSButton(title: "重试启动", target: nil, action: nil)
    private let pickRootButton = NSButton(title: "选择项目目录…", target: nil, action: nil)

    var onRetry: (() -> Void)?
    var onPickRoot: (() -> Void)?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        setupUI()
        applyColors()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyColors()
    }

    private func setupUI() {
        cardView.translatesAutoresizingMaskIntoConstraints = false
        cardView.wantsLayer = true
        cardView.layer?.cornerRadius = 10
        cardView.layer?.borderWidth = 1
        addSubview(cardView)

        iconView.translatesAutoresizingMaskIntoConstraints = false
        iconView.image = NSApp.applicationIconImage
        iconView.imageScaling = .scaleProportionallyUpOrDown

        titleLabel.font = NSFont.systemFont(ofSize: 20, weight: .semibold)
        titleLabel.alignment = .center

        subtitleLabel.font = NSFont.systemFont(ofSize: 12.5, weight: .regular)
        subtitleLabel.alignment = .center

        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.isDisplayedWhenStopped = false

        statusLabel.font = NSFont.systemFont(ofSize: 13, weight: .medium)
        statusLabel.alignment = .center

        let statusRow = NSStackView(views: [spinner, statusLabel])
        statusRow.orientation = .horizontal
        statusRow.alignment = .centerY
        statusRow.spacing = 8

        errorSummaryLabel.font = NSFont.systemFont(ofSize: 13, weight: .medium)
        errorSummaryLabel.maximumNumberOfLines = 4
        errorSummaryLabel.preferredMaxLayoutWidth = 440

        logTextView.isEditable = false
        logTextView.isSelectable = true
        logTextView.drawsBackground = true
        logTextView.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
        logTextView.textContainerInset = NSSize(width: 8, height: 8)
        logTextView.isVerticallyResizable = true
        logTextView.isHorizontallyResizable = false
        logTextView.autoresizingMask = [.width]

        logScrollView.translatesAutoresizingMaskIntoConstraints = false
        logScrollView.documentView = logTextView
        logScrollView.hasVerticalScroller = true
        logScrollView.borderType = .noBorder
        logScrollView.wantsLayer = true
        logScrollView.layer?.cornerRadius = 6
        logScrollView.layer?.borderWidth = 1

        retryButton.bezelStyle = .rounded
        retryButton.keyEquivalent = "\r"
        retryButton.target = self
        retryButton.action = #selector(retryTapped)
        if #available(macOS 11.0, *) {
            retryButton.hasDestructiveAction = false
        }

        pickRootButton.bezelStyle = .rounded
        pickRootButton.target = self
        pickRootButton.action = #selector(pickRootTapped)

        let buttonRow = NSStackView(views: [pickRootButton, retryButton])
        buttonRow.orientation = .horizontal
        buttonRow.spacing = 10

        errorStack.orientation = .vertical
        errorStack.alignment = .centerX
        errorStack.spacing = 10
        errorStack.addArrangedSubview(errorSummaryLabel)
        errorStack.addArrangedSubview(logScrollView)
        errorStack.addArrangedSubview(buttonRow)
        errorStack.isHidden = true

        let mainStack = NSStackView(views: [iconView, titleLabel, subtitleLabel, statusRow, errorStack])
        mainStack.translatesAutoresizingMaskIntoConstraints = false
        mainStack.orientation = .vertical
        mainStack.alignment = .centerX
        mainStack.spacing = 10
        mainStack.setCustomSpacing(4, after: titleLabel)
        mainStack.setCustomSpacing(18, after: subtitleLabel)
        mainStack.setCustomSpacing(16, after: statusRow)
        cardView.addSubview(mainStack)

        NSLayoutConstraint.activate([
            cardView.centerXAnchor.constraint(equalTo: centerXAnchor),
            cardView.centerYAnchor.constraint(equalTo: centerYAnchor),
            cardView.widthAnchor.constraint(equalToConstant: 500),

            iconView.widthAnchor.constraint(equalToConstant: 56),
            iconView.heightAnchor.constraint(equalToConstant: 56),

            logScrollView.widthAnchor.constraint(equalToConstant: 440),
            logScrollView.heightAnchor.constraint(equalToConstant: 148),

            mainStack.topAnchor.constraint(equalTo: cardView.topAnchor, constant: 28),
            mainStack.bottomAnchor.constraint(equalTo: cardView.bottomAnchor, constant: -28),
            mainStack.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 28),
            mainStack.trailingAnchor.constraint(equalTo: cardView.trailingAnchor, constant: -28),
        ])
    }

    private func applyColors() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            layer?.backgroundColor = ClinicalPalette.background.cgColor
            cardView.layer?.backgroundColor = ClinicalPalette.surface.cgColor
            cardView.layer?.borderColor = ClinicalPalette.border.cgColor
            titleLabel.textColor = ClinicalPalette.foreground
            subtitleLabel.textColor = ClinicalPalette.muted
            statusLabel.textColor = ClinicalPalette.primary
            errorSummaryLabel.textColor = ClinicalPalette.danger
            logTextView.backgroundColor = ClinicalPalette.surfaceAlt
            logTextView.textColor = ClinicalPalette.foreground
            logScrollView.layer?.borderColor = ClinicalPalette.border.cgColor
        }
    }

    func showLoading(message: String) {
        statusLabel.stringValue = message
        statusLabel.isHidden = false
        spinner.startAnimation(nil)
        errorStack.isHidden = true
    }

    func showError(summary: String, details: String) {
        spinner.stopAnimation(nil)
        statusLabel.isHidden = true
        errorSummaryLabel.stringValue = summary
        logTextView.string = details
        logTextView.scrollToEndOfDocument(nil)
        errorStack.isHidden = false
    }

    @objc private func retryTapped() {
        onRetry?()
    }

    @objc private func pickRootTapped() {
        onPickRoot?()
    }
}

// MARK: - Native Save Confirmation Toast

private final class SaveToastView: NSView {
    private let messageLabel = NSTextField(labelWithString: "")
    private let revealButton = NSButton(title: "在访达中显示", target: nil, action: nil)
    private let dismissButton = NSButton(title: "×", target: nil, action: nil)
    private var savedURL: URL?
    private var hideWorkItem: DispatchWorkItem?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.cornerRadius = 8
        layer?.borderWidth = 1
        isHidden = true

        messageLabel.font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
        messageLabel.lineBreakMode = .byTruncatingMiddle

        revealButton.bezelStyle = .rounded
        revealButton.controlSize = .small
        revealButton.target = self
        revealButton.action = #selector(revealTapped)

        dismissButton.bezelStyle = .inline
        dismissButton.isBordered = false
        dismissButton.font = NSFont.systemFont(ofSize: 14, weight: .semibold)
        dismissButton.target = self
        dismissButton.action = #selector(dismissTapped)

        let stack = NSStackView(views: [messageLabel, revealButton, dismissButton])
        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.orientation = .horizontal
        stack.alignment = .centerY
        stack.spacing = 10
        addSubview(stack)

        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: topAnchor, constant: 10),
            stack.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -10),
            stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 14),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -12),
            messageLabel.widthAnchor.constraint(lessThanOrEqualToConstant: 260),
        ])

        applyColors()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyColors()
    }

    private func applyColors() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            layer?.backgroundColor = ClinicalPalette.surface.cgColor
            layer?.borderColor = ClinicalPalette.primary.cgColor
            messageLabel.textColor = ClinicalPalette.foreground
            dismissButton.contentTintColor = ClinicalPalette.muted
        }
    }

    func showSavedFile(_ url: URL) {
        hideWorkItem?.cancel()
        savedURL = url
        messageLabel.stringValue = "已保存 \(url.lastPathComponent)"
        alphaValue = 1.0
        isHidden = false

        let item = DispatchWorkItem { [weak self] in
            self?.dismiss()
        }
        hideWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(6), execute: item)
    }

    func dismiss() {
        hideWorkItem?.cancel()
        hideWorkItem = nil
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.16
            self.animator().alphaValue = 0.0
        }, completionHandler: { [weak self] in
            self?.isHidden = true
            self?.alphaValue = 1.0
        })
    }

    @objc private func revealTapped() {
        if let url = savedURL {
            NSWorkspace.shared.activateFileViewerSelecting([url])
        }
        dismiss()
    }

    @objc private func dismissTapped() {
        dismiss()
    }
}

// MARK: - Main Application Delegate

private final class DataClinicAppDelegate: NSObject,
    NSApplicationDelegate,
    NSWindowDelegate,
    WKNavigationDelegate,
    WKUIDelegate,
    WKScriptMessageHandler,
    WKDownloadDelegate
{
    private static let maxDownloadBytes = 100 * 1024 * 1024
    private static let maxDownloadBase64Chars = 140 * 1024 * 1024

    private static let nativeBridgeScript = """
    (function() {
      if (window.__dataclinicNativeBridgeInstalled) return;
      window.__dataclinicNativeBridgeInstalled = true;

      var origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function() {
        try {
          var hasDl = this.hasAttribute("download") || Boolean(this.download);
          var dl = this.getAttribute("download") || this.download || "dataclinic-export";
          var href = this.href || "";
          if (hasDl && typeof href === "string" && href.indexOf("blob:") === 0 &&
              window.webkit && window.webkit.messageHandlers &&
              window.webkit.messageHandlers.dataclinicSaveFile) {
            var filename = String(dl);
            fetch(href)
              .then(function(res) { return res.blob(); })
              .then(function(blob) {
                if (blob.size > 100 * 1024 * 1024) {
                  window.webkit.messageHandlers.dataclinicSaveFile.postMessage({
                    filename: filename,
                    error: "FILE_TOO_LARGE"
                  });
                  return;
                }
                var reader = new FileReader();
                reader.onloadend = function() {
                  var result = typeof reader.result === "string" ? reader.result : "";
                  var comma = result.indexOf(",");
                  var base64 = comma >= 0 ? result.slice(comma + 1) : "";
                  window.webkit.messageHandlers.dataclinicSaveFile.postMessage({
                    filename: filename,
                    base64: base64
                  });
                };
                reader.onerror = function() {
                  window.webkit.messageHandlers.dataclinicSaveFile.postMessage({
                    filename: filename,
                    error: "READ_FAILED"
                  });
                };
                reader.readAsDataURL(blob);
              })
              .catch(function(err) {
                window.webkit.messageHandlers.dataclinicSaveFile.postMessage({
                  filename: filename,
                  error: String(err && err.message ? err.message : err)
                });
              });
            return;
          }
        } catch (_) {}
        return origClick.apply(this, arguments);
      };

      window.print = function() {
        if (window.webkit && window.webkit.messageHandlers &&
            window.webkit.messageHandlers.dataclinicPrint) {
          window.webkit.messageHandlers.dataclinicPrint.postMessage({});
        }
      };
    })();
    """

    private var window: NSWindow!
    private var webView: WKWebView!
    private var splashView: SplashView!
    private var toastView: SaveToastView!

    private let processManager = StudioProcessManager()
    private var repoRoot: URL?
    private var studioURL: URL?
    private var boundPort: Int?
    private var initialPageLoaded = false
    private var activeDownloadDestinations: [ObjectIdentifier: URL] = [:]
    private var signalSources: [DispatchSourceSignal] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenuBar()
        buildMainWindow()
        installSignalHandlers()

        processManager.onReady = { [weak self] url in
            self?.handleStudioReady(url)
        }
        processManager.onFailure = { [weak self] summary, logs in
            self?.handleStudioFailure(summary: summary, logs: logs)
        }

        if #available(macOS 14.0, *) {
            NSApp.activate()
        } else {
            NSApp.activate(ignoringOtherApps: true)
        }
        window.makeKeyAndOrderFront(nil)

        bootStudio()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    func applicationWillTerminate(_ notification: Notification) {
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "dataclinicSaveFile")
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "dataclinicPrint")
        processManager.stop()
    }

    private func installSignalHandlers() {
        for sig in [SIGINT, SIGTERM] {
            signal(sig, SIG_IGN)
            let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            src.setEventHandler {
                NSApp.terminate(nil)
            }
            src.resume()
            signalSources.append(src)
        }
    }

    // MARK: Window & Menu Construction

    private func buildMainWindow() {
        let initialRect = NSRect(x: 0, y: 0, width: 1360, height: 880)
        window = NSWindow(
            contentRect: initialRect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "DataClinic 数诊 — 本地可信数据闸门工作台"
        window.minSize = NSSize(width: 960, height: 640)
        window.collectionBehavior.insert(.fullScreenPrimary)
        window.center()
        window.delegate = self

        let container = NSView(frame: initialRect)
        container.autoresizingMask = [.width, .height]
        window.contentView = container

        let userContent = WKUserContentController()
        let bridgeScript = WKUserScript(
            source: Self.nativeBridgeScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        userContent.addUserScript(bridgeScript)
        userContent.add(self, name: "dataclinicSaveFile")
        userContent.add(self, name: "dataclinicPrint")

        let config = WKWebViewConfiguration()
        config.userContentController = userContent
        config.websiteDataStore = .default()

        webView = WKWebView(frame: container.bounds, configuration: config)
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.isHidden = true
        container.addSubview(webView)

        splashView = SplashView(frame: container.bounds)
        splashView.translatesAutoresizingMaskIntoConstraints = false
        splashView.onRetry = { [weak self] in
            self?.bootStudio()
        }
        splashView.onPickRoot = { [weak self] in
            self?.pickRepoRootAndRestart()
        }
        container.addSubview(splashView)

        toastView = SaveToastView(frame: .zero)
        toastView.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(toastView)

        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: container.topAnchor),
            webView.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: container.trailingAnchor),

            splashView.topAnchor.constraint(equalTo: container.topAnchor),
            splashView.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            splashView.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            splashView.trailingAnchor.constraint(equalTo: container.trailingAnchor),

            toastView.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -20),
            toastView.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -20),
        ])
    }

    private func buildMenuBar() {
        let mainMenu = NSMenu()

        // 1. DataClinic App Menu
        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu(title: "DataClinic")
        let aboutItem = NSMenuItem(title: "关于 DataClinic 数诊", action: #selector(showAboutPanel), keyEquivalent: "")
        aboutItem.target = self
        appMenu.addItem(aboutItem)
        appMenu.addItem(.separator())
        appMenu.addItem(NSMenuItem(
            title: "退出 DataClinic",
            action: #selector(NSApplication.terminate(_:)),
            keyEquivalent: "q"
        ))
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        // 2. 文件 (File)
        let fileMenuItem = NSMenuItem()
        let fileMenu = NSMenu(title: "文件")
        let printItem = NSMenuItem(title: "打印当前页面…", action: #selector(printCurrentPage), keyEquivalent: "p")
        printItem.target = self
        fileMenu.addItem(printItem)

        let openRunsItem = NSMenuItem(title: "打开运行目录", action: #selector(openRunsDirectory), keyEquivalent: "o")
        openRunsItem.keyEquivalentModifierMask = [.command, .shift]
        openRunsItem.target = self
        fileMenu.addItem(openRunsItem)

        fileMenu.addItem(.separator())

        let pickRootItem = NSMenuItem(title: "重新选择项目目录…", action: #selector(pickRepoRootAndRestart), keyEquivalent: "")
        pickRootItem.target = self
        fileMenu.addItem(pickRootItem)

        fileMenu.addItem(.separator())
        fileMenu.addItem(NSMenuItem(
            title: "关闭窗口",
            action: #selector(NSWindow.performClose(_:)),
            keyEquivalent: "w"
        ))
        fileMenuItem.submenu = fileMenu
        mainMenu.addItem(fileMenuItem)

        // 3. 编辑 (Edit) — essential for Cmd+C/V/X/A/Z inside WKWebView inputs
        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(NSMenuItem(title: "撤销", action: Selector(("undo:")), keyEquivalent: "z"))
        let redoItem = NSMenuItem(title: "重做", action: Selector(("redo:")), keyEquivalent: "z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redoItem)
        editMenu.addItem(.separator())
        editMenu.addItem(NSMenuItem(title: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x"))
        editMenu.addItem(NSMenuItem(title: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c"))
        editMenu.addItem(NSMenuItem(title: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v"))
        editMenu.addItem(NSMenuItem(title: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"))
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        // 4. 视图 (View)
        let viewMenuItem = NSMenuItem()
        let viewMenu = NSMenu(title: "视图")
        let reloadItem = NSMenuItem(title: "重新加载", action: #selector(reloadStudio), keyEquivalent: "r")
        reloadItem.target = self
        viewMenu.addItem(reloadItem)

        viewMenu.addItem(.separator())

        let presenterItem = NSMenuItem(title: "演播大屏模式", action: #selector(togglePresenterMode), keyEquivalent: "p")
        presenterItem.keyEquivalentModifierMask = [.command, .shift]
        presenterItem.target = self
        viewMenu.addItem(presenterItem)

        let themeItem = NSMenuItem(title: "切换亮/暗主题", action: #selector(toggleTheme), keyEquivalent: "d")
        themeItem.keyEquivalentModifierMask = [.command, .shift]
        themeItem.target = self
        viewMenu.addItem(themeItem)

        viewMenu.addItem(.separator())

        let fullScreenItem = NSMenuItem(
            title: "进入全屏",
            action: #selector(NSWindow.toggleFullScreen(_:)),
            keyEquivalent: "f"
        )
        fullScreenItem.keyEquivalentModifierMask = [.command, .control]
        viewMenu.addItem(fullScreenItem)

        viewMenuItem.submenu = viewMenu
        mainMenu.addItem(viewMenuItem)

        NSApp.mainMenu = mainMenu
    }

    // MARK: Studio Boot Flow

    private func bootStudio() {
        processManager.stop()
        initialPageLoaded = false
        studioURL = nil
        boundPort = nil
        splashView.alphaValue = 1.0
        splashView.isHidden = false
        webView.isHidden = true
        splashView.showLoading(message: "正在定位 DataClinic 项目目录…")

        if let root = repoRoot ?? RepoDiscovery.discoverRepoRoot() {
            repoRoot = root
            startBackend(in: root)
            return
        }

        splashView.showLoading(message: "请选择 DataClinic 项目根目录…")
        RepoDiscovery.promptForRepoRoot(parentWindow: window) { [weak self] selected in
            guard let self else { return }
            if let selected {
                self.repoRoot = selected
                self.startBackend(in: selected)
            } else {
                self.splashView.showError(
                    summary: "未定位到 DataClinic 项目目录",
                    details: "请点击下方「选择项目目录…」指向包含 package.json 与 src/cli.ts 的目录，或通过 DATACLINIC_ROOT 环境变量指定。"
                )
            }
        }
    }

    private func startBackend(in root: URL) {
        let nodeModulesDir = root.appendingPathComponent("node_modules")
        if !FileManager.default.fileExists(atPath: nodeModulesDir.path) {
            splashView.showError(
                summary: "项目目录缺少 node_modules 依赖",
                details: "当前目录：\(root.path)\n\n请先在该目录执行 npm install，随后点击「重试启动」。"
            )
            return
        }

        guard let nodeBin = NodeDiscovery.discoverNodeBinary() else {
            splashView.showError(
                summary: "未找到 Node.js 运行时",
                details: "已检查 DATACLINIC_NODE_BIN、/opt/homebrew/bin/node、/usr/local/bin/node、nvm、fnm、Volta 及 login shell PATH。\n请安装 Node.js 20+ 或设置 DATACLINIC_NODE_BIN 后重试。"
            )
            return
        }

        splashView.showLoading(message: "正在启动本地 Studio 引擎…")
        processManager.start(nodeBinary: nodeBin, repoRoot: root)
    }

    private func handleStudioReady(_ url: URL) {
        studioURL = url
        boundPort = url.port
        splashView.showLoading(message: "本地引擎已就绪，正在载入工作台…")
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        webView.load(request)
    }

    private func handleStudioFailure(summary: String, logs: String) {
        studioURL = nil
        boundPort = nil
        webView.isHidden = true
        splashView.alphaValue = 1.0
        splashView.isHidden = false
        splashView.showError(summary: summary, details: logs)
    }

    private func revealWebViewIfNeeded() {
        guard !initialPageLoaded else { return }
        initialPageLoaded = true
        webView.isHidden = false
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.18
            self.splashView.animator().alphaValue = 0.0
        }, completionHandler: { [weak self] in
            self?.splashView.isHidden = true
            self?.splashView.alphaValue = 1.0
        })
    }

    // MARK: Menu Actions

    @objc private func showAboutPanel() {
        let version = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "0.3.0"
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = "DataClinic 数诊 v\(version)"
        alert.informativeText = "本地可信数据闸门工作台。\n全部计算与存储仅在本机回环端口运行，关闭窗口即自动回收后台进程。"
        alert.addButton(withTitle: "确定")
        alert.beginSheetModal(for: window, completionHandler: nil)
    }

    @objc private func openRunsDirectory() {
        guard let root = repoRoot ?? RepoDiscovery.discoverRepoRoot() else {
            return
        }
        let runsURL = root.appendingPathComponent("runs", isDirectory: true)
        if !FileManager.default.fileExists(atPath: runsURL.path) {
            try? FileManager.default.createDirectory(at: runsURL, withIntermediateDirectories: true)
        }
        NSWorkspace.shared.open(runsURL)
    }

    @objc private func pickRepoRootAndRestart() {
        RepoDiscovery.promptForRepoRoot(parentWindow: window) { [weak self] selected in
            guard let self, let selected else { return }
            self.repoRoot = selected
            self.bootStudio()
        }
    }

    @objc private func reloadStudio() {
        if let url = studioURL {
            webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
        } else {
            bootStudio()
        }
    }

    @objc private func togglePresenterMode() {
        webView.evaluateJavaScript("document.getElementById('presenter-toggle')?.click();", completionHandler: nil)
    }

    @objc private func toggleTheme() {
        webView.evaluateJavaScript("document.getElementById('theme-toggle')?.click();", completionHandler: nil)
    }

    @objc private func printCurrentPage() {
        guard !webView.isHidden else { return }
        let printInfo = (NSPrintInfo.shared.copy() as? NSPrintInfo) ?? NSPrintInfo.shared
        printInfo.horizontalPagination = .fit
        printInfo.verticalPagination = .automatic
        printInfo.isHorizontallyCentered = true
        let op = webView.printOperation(with: printInfo)
        op.showsPrintPanel = true
        op.showsProgressPanel = true
        op.runModal(for: window, delegate: nil, didRun: nil, contextInfo: nil)
    }

    // MARK: WKNavigationDelegate (Strict Loopback Containment)

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        guard StudioOriginGuard.isAllowedURL(url, boundPort: boundPort) else {
            decisionHandler(.cancel)
            return
        }
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        if let url = navigationResponse.response.url,
           !StudioOriginGuard.isAllowedURL(url, boundPort: boundPort) {
            decisionHandler(.cancel)
            return
        }
        if !navigationResponse.canShowMIMEType {
            decisionHandler(.download)
            return
        }
        if let http = navigationResponse.response as? HTTPURLResponse,
           let disp = http.value(forHTTPHeaderField: "Content-Disposition")?.lowercased(),
           disp.contains("attachment") {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        revealWebViewIfNeeded()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
            return
        }
        if nsError.domain == "WebKitErrorDomain" && nsError.code == 102 {
            return
        }
        if !initialPageLoaded {
            handleStudioFailure(
                summary: "工作台页面载入失败",
                logs: nsError.localizedDescription
            )
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if let url = studioURL {
            webView.load(URLRequest(url: url))
        }
    }

    // MARK: WKUIDelegate (Native File Picker & Dialogs)

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canCreateDirectories = false

        let supportedExtensions = ["csv", "xlsx", "xls", "tsv", "jsonl", "ndjson", "parquet"]
        var contentTypes: [UTType] = [.commaSeparatedText, .tabSeparatedText, .json]
        for ext in supportedExtensions {
            if let ut = UTType(filenameExtension: ext), !contentTypes.contains(ut) {
                contentTypes.append(ut)
            }
        }
        panel.allowedContentTypes = contentTypes

        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "DataClinic 数诊"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        alert.beginSheetModal(for: window) { _ in
            completionHandler()
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "DataClinic 数诊"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { response in
            completionHandler(response == .alertFirstButtonReturn)
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "DataClinic 数诊"
        alert.informativeText = prompt
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24))
        input.stringValue = defaultText ?? ""
        alert.accessoryView = input
        alert.beginSheetModal(for: window) { response in
            completionHandler(response == .alertFirstButtonReturn ? input.stringValue : nil)
        }
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url,
           StudioOriginGuard.isAllowedURL(url, boundPort: boundPort) {
            webView.load(navigationAction.request)
        }
        return nil
    }

    // MARK: WKScriptMessageHandler (Native Blob Save & Print Bridge)

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "dataclinicPrint" {
            printCurrentPage()
            return
        }
        guard message.name == "dataclinicSaveFile",
              let payload = message.body as? [String: Any] else {
            return
        }

        let rawName = (payload["filename"] as? String) ?? "dataclinic-export"
        let safeName = sanitizeFilename(rawName)

        if let errCode = payload["error"] as? String {
            let reason = errCode == "FILE_TOO_LARGE"
                ? "导出文件超过 100 MB 桌面直存上限，请从运行目录直接获取。"
                : "读取导出内容失败：\(errCode)"
            showSimpleAlert(title: "保存文件失败", message: reason, style: .warning)
            return
        }

        guard let base64 = payload["base64"] as? String else {
            showSimpleAlert(title: "保存文件失败", message: "未收到有效的文件数据。", style: .warning)
            return
        }

        guard base64.utf8.count <= Self.maxDownloadBase64Chars,
              let data = Data(base64Encoded: base64),
              data.count <= Self.maxDownloadBytes else {
            showSimpleAlert(
                title: "保存文件失败",
                message: "导出文件无效或超过 100 MB 桌面保存上限。",
                style: .warning
            )
            return
        }

        presentSavePanel(suggestedFilename: safeName) { [weak self] destinationURL in
            guard let self, let destinationURL else { return }
            do {
                try data.write(to: destinationURL, options: .atomic)
                self.toastView.showSavedFile(destinationURL)
            } catch {
                self.showSimpleAlert(
                    title: "写入文件失败",
                    message: error.localizedDescription,
                    style: .warning
                )
            }
        }
    }

    // MARK: WKDownloadDelegate (Non-Blob Download Fallback)

    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        let safeName = sanitizeFilename(suggestedFilename)
        presentSavePanel(suggestedFilename: safeName) { [weak self] destinationURL in
            if let destinationURL {
                self?.activeDownloadDestinations[ObjectIdentifier(download)] = destinationURL
            }
            completionHandler(destinationURL)
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        let key = ObjectIdentifier(download)
        if let destinationURL = activeDownloadDestinations.removeValue(forKey: key) {
            toastView.showSavedFile(destinationURL)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        activeDownloadDestinations.removeValue(forKey: ObjectIdentifier(download))
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
            return
        }
        showSimpleAlert(title: "下载失败", message: nsError.localizedDescription, style: .warning)
    }

    // MARK: Helpers

    private func sanitizeFilename(_ raw: String) -> String {
        let last = URL(fileURLWithPath: raw).lastPathComponent
        let cleaned = last
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: ":", with: "_")
            .replacingOccurrences(of: "\0", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty || cleaned == "." || cleaned == ".." {
            return "dataclinic-export"
        }
        return cleaned
    }

    private func presentSavePanel(suggestedFilename: String, completion: @escaping (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.title = "保存导出文件"
        panel.nameFieldStringValue = suggestedFilename
        panel.canCreateDirectories = true
        if let downloadsDir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first {
            panel.directoryURL = downloadsDir
        }
        panel.beginSheetModal(for: window) { response in
            completion(response == .OK ? panel.url : nil)
        }
    }

    private func showSimpleAlert(title: String, message: String, style: NSAlert.Style) {
        let alert = NSAlert()
        alert.alertStyle = style
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        alert.beginSheetModal(for: window, completionHandler: nil)
    }
}

// MARK: - Entry Point

let app = NSApplication.shared
app.setActivationPolicy(.regular)
private let delegate = DataClinicAppDelegate()
app.delegate = delegate
app.run()
