import Cocoa
import Darwin
import UniformTypeIdentifiers
import WebKit

// MARK: - Loopback Guard

private enum NextOriginGuard {
    static let listeningPattern = #"DataClinic Studio Next listening on (http://127\.0\.0\.1:\d+)"#

    static func parseListeningURL(from line: String) -> URL? {
        guard let regex = try? NSRegularExpression(pattern: listeningPattern) else { return nil }
        let range = NSRange(line.startIndex..<line.endIndex, in: line)
        guard let match = regex.firstMatch(in: line, range: range),
              match.numberOfRanges >= 2,
              let urlRange = Range(match.range(at: 1), in: line) else { return nil }
        let candidate = String(line[urlRange])
        guard let url = URL(string: candidate),
              url.scheme == "http",
              url.host == "127.0.0.1",
              let port = url.port,
              (1...65535).contains(port) else { return nil }
        return url
    }

    static func isAllowedLoopbackHTTPURL(_ url: URL, boundPort: Int?) -> Bool {
        guard let scheme = url.scheme?.lowercased(),
              scheme == "http",
              url.host == "127.0.0.1",
              let expectedPort = boundPort,
              url.port == expectedPort else {
            return false
        }
        return true
    }

    static func isAllowedURL(_ url: URL, boundPort: Int?) -> Bool {
        if url.absoluteString == "about:blank" { return true }
        guard let scheme = url.scheme?.lowercased() else { return false }
        if scheme == "blob" || scheme == "data" { return true }
        return isAllowedLoopbackHTTPURL(url, boundPort: boundPort)
    }
}

// MARK: - Studio Next & SemVer Node Discovery

private enum StudioNextDiscovery {
    static let userDefaultsKey = "DataClinicStudioNextRoot"

    static func isValidStudioNextRoot(_ url: URL) -> Bool {
        let fm = FileManager.default
        let pkg = url.appendingPathComponent("package.json")
        let entry = url.appendingPathComponent("server/index.ts")
        return fm.fileExists(atPath: pkg.path) && fm.fileExists(atPath: entry.path)
    }

    static func discoverRoot() -> URL? {
        if let env = ProcessInfo.processInfo.environment["DATACLINIC_STUDIO_NEXT_ROOT"], !env.isEmpty {
            let candidate = URL(fileURLWithPath: env, isDirectory: true).standardizedFileURL
            if isValidStudioNextRoot(candidate) { return candidate }
        }

        if let envRepo = ProcessInfo.processInfo.environment["DATACLINIC_ROOT"], !envRepo.isEmpty {
            let nested = URL(fileURLWithPath: envRepo, isDirectory: true)
                .standardizedFileURL
                .appendingPathComponent("studio-next", isDirectory: true)
            if isValidStudioNextRoot(nested) { return nested }
        }

        var current = (Bundle.main.bundleURL.resolvingSymlinksInPath().path as NSString).deletingLastPathComponent
        var visited = Set<String>()
        while !current.isEmpty && !visited.contains(current) && visited.count < 64 {
            visited.insert(current)
            let dir = URL(fileURLWithPath: current, isDirectory: true).standardizedFileURL
            if isValidStudioNextRoot(dir) { return dir }
            let nested = dir.appendingPathComponent("studio-next", isDirectory: true)
            if isValidStudioNextRoot(nested) { return nested }
            if current == "/" { break }
            let parent = (current as NSString).deletingLastPathComponent
            if parent == current { break }
            current = parent
        }

        if let plistRoot = Bundle.main.object(forInfoDictionaryKey: "DataClinicStudioNextRoot") as? String,
           !plistRoot.isEmpty {
            let candidate = URL(fileURLWithPath: plistRoot, isDirectory: true).standardizedFileURL
            if isValidStudioNextRoot(candidate) { return candidate }
        }

        if let saved = UserDefaults.standard.string(forKey: userDefaultsKey), !saved.isEmpty {
            let candidate = URL(fileURLWithPath: saved, isDirectory: true).standardizedFileURL
            if isValidStudioNextRoot(candidate) { return candidate }
        }
        return nil
    }

    static func persistRoot(_ url: URL) {
        UserDefaults.standard.set(url.standardizedFileURL.path, forKey: userDefaultsKey)
    }

    static func promptForRoot(parentWindow: NSWindow?, completion: @escaping (URL?) -> Void) {
        let panel = NSOpenPanel()
        panel.title = "选择 studio-next 目录"
        panel.message = "请选择包含 package.json 与 server/index.ts 的 studio-next 目录（或 DataClinic 仓库根目录）"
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
            if isValidStudioNextRoot(normalized) {
                persistRoot(normalized)
                completion(normalized)
                return
            }
            let nested = normalized.appendingPathComponent("studio-next", isDirectory: true)
            if isValidStudioNextRoot(nested) {
                persistRoot(nested)
                completion(nested)
                return
            }
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "目录校验未通过"
            alert.informativeText = "所选目录未找到有效的 studio-next/package.json 或 server/index.ts。"
            alert.addButton(withTitle: "重新选择")
            alert.addButton(withTitle: "取消")
            if alert.runModal() == .alertFirstButtonReturn {
                promptForRoot(parentWindow: parentWindow, completion: completion)
            } else {
                completion(nil)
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
    static let minimumPreferredMajor = 22

    struct SemVer: Comparable, Equatable {
        let major: Int
        let minor: Int
        let patch: Int
        let isPrerelease: Bool

        init?(parsing raw: String) {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return nil }
            let withoutPrefix = (trimmed.hasPrefix("v") || trimmed.hasPrefix("V"))
                ? String(trimmed.dropFirst())
                : trimmed
            let withoutBuild = withoutPrefix.split(separator: "+", maxSplits: 1).first.map(String.init) ?? withoutPrefix
            let dashParts = withoutBuild.split(separator: "-", maxSplits: 1)
            let core = String(dashParts[0])
            let isPre = dashParts.count > 1

            let components = core.split(separator: ".", omittingEmptySubsequences: false)
            guard (2...3).contains(components.count),
                  let major = Int(components[0]), major >= 0,
                  let minor = Int(components[1]), minor >= 0 else {
                return nil
            }
            let patch: Int
            if components.count == 3 {
                guard let parsedPatch = Int(components[2]), parsedPatch >= 0 else { return nil }
                patch = parsedPatch
            } else {
                patch = 0
            }

            self.major = major
            self.minor = minor
            self.patch = patch
            self.isPrerelease = isPre
        }

        static func < (lhs: SemVer, rhs: SemVer) -> Bool {
            if lhs.major != rhs.major { return lhs.major < rhs.major }
            if lhs.minor != rhs.minor { return lhs.minor < rhs.minor }
            if lhs.patch != rhs.patch { return lhs.patch < rhs.patch }
            if lhs.isPrerelease != rhs.isPrerelease {
                return lhs.isPrerelease && !rhs.isPrerelease
            }
            return false
        }
    }

    struct NodeCandidate {
        let path: String
        let version: SemVer?
    }

    private static func isExecutable(_ path: String) -> Bool {
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: path, isDirectory: &isDir), !isDir.boolValue else {
            return false
        }
        return FileManager.default.isExecutableFile(atPath: path)
    }

    static func compareSemverDescending(_ lhs: SemVer, _ rhs: SemVer) -> Bool {
        lhs > rhs
    }

    static func scanVersionedNodes(under baseDir: URL, relativeBinary: String) -> [NodeCandidate] {
        guard let entries = try? FileManager.default.contentsOfDirectory(atPath: baseDir.path) else {
            return []
        }
        var discovered: [NodeCandidate] = []
        for entry in entries {
            guard let version = SemVer(parsing: entry) else { continue }
            let candidate = baseDir
                .appendingPathComponent(entry, isDirectory: true)
                .appendingPathComponent(relativeBinary)
                .path
            if isExecutable(candidate) {
                discovered.append(NodeCandidate(path: candidate, version: version))
            }
        }
        return discovered.sorted { lhs, rhs in
            switch (lhs.version, rhs.version) {
            case let (lv?, rv?):
                return lv != rv ? compareSemverDescending(lv, rv) : lhs.path < rhs.path
            case (_?, nil):
                return true
            case (nil, _?):
                return false
            case (nil, nil):
                return lhs.path < rhs.path
            }
        }
    }

    static func selectBestCandidate(from candidates: [NodeCandidate]) -> NodeCandidate? {
        guard !candidates.isEmpty else { return nil }
        let sorted = candidates.sorted { lhs, rhs in
            let lPreferred = (lhs.version?.major ?? -1) >= minimumPreferredMajor
            let rPreferred = (rhs.version?.major ?? -1) >= minimumPreferredMajor
            if lPreferred != rPreferred { return lPreferred }
            switch (lhs.version, rhs.version) {
            case let (lv?, rv?):
                return lv != rv ? compareSemverDescending(lv, rv) : lhs.path < rhs.path
            case (_?, nil):
                return true
            case (nil, _?):
                return false
            case (nil, nil):
                return lhs.path < rhs.path
            }
        }
        return sorted.first
    }

    static func discoverVersionedNode(homeDirectory: URL) -> NodeCandidate? {
        var versionedCandidates: [NodeCandidate] = []

        var nvmDirs = [homeDirectory.appendingPathComponent(".nvm/versions/node", isDirectory: true)]
        if let nvmDirEnv = ProcessInfo.processInfo.environment["NVM_DIR"],
           !nvmDirEnv.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let customNvm = URL(fileURLWithPath: nvmDirEnv, isDirectory: true)
                .appendingPathComponent("versions/node", isDirectory: true)
            if !nvmDirs.contains(customNvm) { nvmDirs.insert(customNvm, at: 0) }
        }
        for dir in nvmDirs {
            versionedCandidates.append(contentsOf: scanVersionedNodes(under: dir, relativeBinary: "bin/node"))
        }

        var fnmDirs = [
            homeDirectory.appendingPathComponent(".fnm/node-versions", isDirectory: true),
            homeDirectory.appendingPathComponent("Library/Application Support/fnm/node-versions", isDirectory: true),
        ]
        if let fnmDirEnv = ProcessInfo.processInfo.environment["FNM_DIR"],
           !fnmDirEnv.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let customFnm = URL(fileURLWithPath: fnmDirEnv, isDirectory: true)
                .appendingPathComponent("node-versions", isDirectory: true)
            if !fnmDirs.contains(customFnm) { fnmDirs.insert(customFnm, at: 0) }
        }
        for dir in fnmDirs {
            versionedCandidates.append(contentsOf: scanVersionedNodes(under: dir, relativeBinary: "installation/bin/node"))
        }

        return selectBestCandidate(from: versionedCandidates)
    }

    private static func probeNodeVersion(binary: String) -> SemVer? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: binary)
        process.arguments = ["-v"]
        let outPipe = Pipe()
        process.standardOutput = outPipe
        process.standardError = Pipe()
        process.standardInput = FileHandle.nullDevice
        do { try process.run() } catch { return nil }
        let deadline = Date().addingTimeInterval(2.0)
        while process.isRunning && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.02)
        }
        if process.isRunning {
            process.terminate()
            return nil
        }
        guard process.terminationStatus == 0 else { return nil }
        let data = outPipe.fileHandleForReading.readDataToEndOfFile()
        guard let output = String(data: data, encoding: .utf8) else { return nil }
        for line in output.split(whereSeparator: \.isNewline) {
            if let parsed = SemVer(parsing: String(line)) { return parsed }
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
        do { try process.run() } catch { return nil }
        let deadline = Date().addingTimeInterval(3.0)
        while process.isRunning && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.05)
        }
        if process.isRunning {
            process.terminate()
            return nil
        }
        guard process.terminationStatus == 0 else { return nil }
        let data = outPipe.fileHandleForReading.readDataToEndOfFile()
        guard let output = String(data: data, encoding: .utf8) else { return nil }
        for line in output.split(whereSeparator: \.isNewline).reversed() {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.hasPrefix("/"), isExecutable(trimmed) { return trimmed }
        }
        return nil
    }

    static func discoverNodeBinary() -> String? {
        if let envBin = ProcessInfo.processInfo.environment["DATACLINIC_NODE_BIN"],
           !envBin.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           isExecutable(envBin) {
            return envBin
        }

        var fallbacks: [NodeCandidate] = []
        for path in ["/opt/homebrew/bin/node", "/usr/local/bin/node"] where isExecutable(path) {
            let version = probeNodeVersion(binary: path)
            let candidate = NodeCandidate(path: path, version: version)
            if let version, version.major >= minimumPreferredMajor { return candidate.path }
            fallbacks.append(candidate)
        }

        let home = FileManager.default.homeDirectoryForCurrentUser
        if let bestVersioned = discoverVersionedNode(homeDirectory: home) {
            if let version = bestVersioned.version, version.major >= minimumPreferredMajor {
                return bestVersioned.path
            }
            fallbacks.append(bestVersioned)
        }

        let voltaNode = home.appendingPathComponent(".volta/bin/node").path
        if isExecutable(voltaNode) {
            let version = probeNodeVersion(binary: voltaNode)
            let candidate = NodeCandidate(path: voltaNode, version: version)
            if let version, version.major >= minimumPreferredMajor { return candidate.path }
            fallbacks.append(candidate)
        }

        if let shellNode = probeViaLoginShell() {
            let version = probeNodeVersion(binary: shellNode)
            let candidate = NodeCandidate(path: shellNode, version: version)
            if let version, version.major >= minimumPreferredMajor { return candidate.path }
            fallbacks.append(candidate)
        }

        return selectBestCandidate(from: fallbacks)?.path
    }
}

// MARK: - External MCP Process Monitoring

private enum McpProcessMonitor {
    static func matchingProcessCount(psOutput: String, repoRoot: URL) -> Int {
        let root = repoRoot.resolvingSymlinksInPath().path
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !root.isEmpty else { return 0 }
        let markers = [
            "/\(root)/dist/src/cli.js mcp --db ",
            "/\(root)/src/cli.ts mcp --db ",
        ]
        return psOutput
            .split(whereSeparator: \.isNewline)
            .reduce(into: 0) { count, rawLine in
                let line = String(rawLine).trimmingCharacters(in: .whitespaces)
                guard let firstSpace = line.firstIndex(where: { $0 == " " || $0 == "\t" }) else {
                    return
                }
                let command = String(line[line.index(after: firstSpace)...])
                if markers.contains(where: { command.contains($0) }) {
                    count += 1
                }
            }
    }

    static func activeCount(repoRoot: URL) -> Int {
        let process = Process()
        let pipe = Pipe()
        process.executableURL = URL(fileURLWithPath: "/bin/ps")
        process.arguments = ["-axo", "pid=,command="]
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        process.standardInput = FileHandle.nullDevice
        do {
            try process.run()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            guard process.terminationStatus == 0 else { return 0 }
            return matchingProcessCount(
                psOutput: String(decoding: data, as: UTF8.self),
                repoRoot: repoRoot
            )
        } catch {
            return 0
        }
    }
}

// MARK: - Isolated Backend Process Manager

private final class NextServerProcessManager {
    private let queue = DispatchQueue(label: "io.dataclinic.studio.next.process")
    private var childPid: pid_t = 0
    private var childPgid: pid_t = 0
    private var stdoutReadFD: Int32 = -1
    private var stderrReadFD: Int32 = -1
    private var stdoutSource: DispatchSourceRead?
    private var stderrSource: DispatchSourceRead?
    private var exitSource: DispatchSourceProcess?
    private var bootTimer: DispatchSourceTimer?
    private var stdoutBuffer = ""
    private var stderrBuffer = ""
    private var logRing: [String] = []
    private var isStopping = false
    private var readyDelivered = false

    var bootTimeoutSeconds: Int = 30
    var graceTimeoutSeconds: TimeInterval = 1.5
    var onReady: ((URL) -> Void)?
    var onFailure: ((String, String) -> Void)?

    func start(nodeBinary: String, studioNextRoot: URL) {
        stop()
        queue.sync {
            isStopping = false
            readyDelivered = false
            stdoutBuffer = ""
            stderrBuffer = ""
            logRing.removeAll()
        }

        var outPipe: [Int32] = [-1, -1]
        var errPipe: [Int32] = [-1, -1]
        guard pipe(&outPipe) == 0 else {
            notifyFailure("无法创建标准输出管道（errno=\(errno)）")
            return
        }
        guard pipe(&errPipe) == 0 else {
            close(outPipe[0])
            close(outPipe[1])
            notifyFailure("无法创建错误输出管道（errno=\(errno)）")
            return
        }

        let devNull = open("/dev/null", O_RDONLY)
        var actions: posix_spawn_file_actions_t?
        posix_spawn_file_actions_init(&actions)
        defer { posix_spawn_file_actions_destroy(&actions) }

        if devNull >= 0 {
            posix_spawn_file_actions_adddup2(&actions, devNull, STDIN_FILENO)
            posix_spawn_file_actions_addclose(&actions, devNull)
        }
        posix_spawn_file_actions_adddup2(&actions, outPipe[1], STDOUT_FILENO)
        posix_spawn_file_actions_adddup2(&actions, errPipe[1], STDERR_FILENO)
        posix_spawn_file_actions_addclose(&actions, outPipe[0])
        posix_spawn_file_actions_addclose(&actions, outPipe[1])
        posix_spawn_file_actions_addclose(&actions, errPipe[0])
        posix_spawn_file_actions_addclose(&actions, errPipe[1])

        // Prefer running from DataClinic repo root when root node_modules exists so tsx/esm resolves out-of-the-box.
        let repoRoot = studioNextRoot.deletingLastPathComponent()
        let useRepoRoot = FileManager.default.fileExists(
            atPath: repoRoot.appendingPathComponent("node_modules").path
        ) && FileManager.default.fileExists(
            atPath: repoRoot.appendingPathComponent("studio-next/server/index.ts").path
        )
        let workingDir = useRepoRoot ? repoRoot : studioNextRoot
        let entryRelPath = useRepoRoot ? "studio-next/server/index.ts" : "server/index.ts"

        if #available(macOS 26.0, *) {
            posix_spawn_file_actions_addchdir(&actions, workingDir.path)
        } else {
            posix_spawn_file_actions_addchdir_np(&actions, workingDir.path)
        }

        var attr: posix_spawnattr_t?
        posix_spawnattr_init(&attr)
        defer { posix_spawnattr_destroy(&attr) }
        posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETPGROUP))
        posix_spawnattr_setpgroup(&attr, 0)

        let args = [
            nodeBinary,
            "--no-warnings",
            "--import",
            "tsx/esm",
            entryRelPath,
            "--port",
            "0",
            "--host",
            "127.0.0.1",
        ]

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
        let envStrings = env.map { "\($0.key)=\($0.value)" }

        let cArgs: [UnsafeMutablePointer<CChar>?] = args.map { strdup($0) } + [nil]
        let cEnv: [UnsafeMutablePointer<CChar>?] = envStrings.map { strdup($0) } + [nil]
        defer {
            for p in cArgs where p != nil { free(p) }
            for p in cEnv where p != nil { free(p) }
        }

        var pid: pid_t = 0
        let rc = posix_spawn(&pid, nodeBinary, &actions, &attr, cArgs, cEnv)
        if devNull >= 0 { close(devNull) }
        close(outPipe[1])
        close(errPipe[1])

        guard rc == 0, pid > 0 else {
            close(outPipe[0])
            close(errPipe[0])
            notifyFailure("启动 Studio Next 网关失败：\(String(cString: strerror(rc)))")
            return
        }

        queue.sync {
            childPid = pid
            childPgid = pid
            stdoutReadFD = outPipe[0]
            stderrReadFD = errPipe[0]
            configureNonBlocking(outPipe[0])
            configureNonBlocking(errPipe[0])

            stdoutSource = makeReader(fd: outPipe[0], isStdout: true)
            stderrSource = makeReader(fd: errPipe[0], isStdout: false)
            stdoutSource?.resume()
            stderrSource?.resume()

            let exitSrc = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: queue)
            exitSrc.setEventHandler { [weak self] in
                self?.handleProcessExitLocked(expectedPid: pid)
            }
            exitSource = exitSrc
            exitSrc.resume()

            let timeoutSeconds = max(1, bootTimeoutSeconds)
            let timer = DispatchSource.makeTimerSource(queue: queue)
            timer.schedule(deadline: .now() + .seconds(timeoutSeconds))
            timer.setEventHandler { [weak self] in
                guard let self, !self.readyDelivered, !self.isStopping else { return }
                self.bootTimer?.cancel()
                self.bootTimer = nil
                self.drainActivePipesLocked()
                self.terminateActiveProcessGroupLocked()
                self.drainActivePipesLocked()
                let logs = self.snapshotLogs()
                self.teardownSourcesLocked()
                self.deliverFailure("Studio Next 启动超时（\(timeoutSeconds) 秒未就绪）", logs: logs)
            }
            bootTimer = timer
            timer.resume()

            var earlyStatus: Int32 = 0
            if waitpid(pid, &earlyStatus, WNOHANG) == pid {
                handleProcessExitLocked(expectedPid: pid, preReapedStatus: earlyStatus)
            }
        }
    }

    func stop() {
        queue.sync {
            isStopping = true
            bootTimer?.cancel()
            bootTimer = nil
            terminateActiveProcessGroupLocked()
            teardownSourcesLocked()
        }
    }

    private func configureNonBlocking(_ fd: Int32) {
        let flags = fcntl(fd, F_GETFL)
        if flags >= 0 { _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK) }
    }

    private func makeReader(fd: Int32, isStdout: Bool) -> DispatchSourceRead {
        let src = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        src.setEventHandler { [weak self] in
            self?.drainPipeLocked(fd: fd, isStdout: isStdout, source: src)
        }
        src.setCancelHandler { close(fd) }
        return src
    }

    private func drainPipeLocked(fd: Int32, isStdout: Bool, source: DispatchSourceRead) {
        var buf = [UInt8](repeating: 0, count: 4096)
        while true {
            let n = read(fd, &buf, buf.count)
            if n > 0 {
                let chunk = String(decoding: buf[0..<n], as: UTF8.self)
                consumeLocked(chunk, isStdout: isStdout)
            } else if n == 0 {
                flushTrailingBufferLocked(isStdout: isStdout)
                source.cancel()
                if isStdout { stdoutSource = nil; stdoutReadFD = -1 }
                else { stderrSource = nil; stderrReadFD = -1 }
                break
            } else {
                if errno == EAGAIN || errno == EWOULDBLOCK { break }
                source.cancel()
                if isStdout { stdoutSource = nil; stdoutReadFD = -1 }
                else { stderrSource = nil; stderrReadFD = -1 }
                break
            }
        }
    }

    private func consumeLocked(_ chunk: String, isStdout: Bool) {
        if isStdout {
            stdoutBuffer.append(chunk)
            while let nl = stdoutBuffer.range(of: "\n") {
                let line = String(stdoutBuffer[..<nl.lowerBound]).trimmingCharacters(in: CharacterSet(charactersIn: "\r"))
                stdoutBuffer.removeSubrange(..<nl.upperBound)
                processLineLocked(line, isStdout: true)
            }
        } else {
            stderrBuffer.append(chunk)
            while let nl = stderrBuffer.range(of: "\n") {
                let line = String(stderrBuffer[..<nl.lowerBound]).trimmingCharacters(in: CharacterSet(charactersIn: "\r"))
                stderrBuffer.removeSubrange(..<nl.upperBound)
                processLineLocked(line, isStdout: false)
            }
        }
    }

    private func flushTrailingBufferLocked(isStdout: Bool) {
        if isStdout, !stdoutBuffer.isEmpty {
            let line = stdoutBuffer.trimmingCharacters(in: .newlines)
            stdoutBuffer = ""
            if !line.isEmpty { processLineLocked(line, isStdout: true) }
        } else if !isStdout, !stderrBuffer.isEmpty {
            let line = stderrBuffer.trimmingCharacters(in: .newlines)
            stderrBuffer = ""
            if !line.isEmpty { processLineLocked(line, isStdout: false) }
        }
    }

    private func processLineLocked(_ line: String, isStdout: Bool) {
        if !line.isEmpty {
            logRing.append("\(isStdout ? "[stdout]" : "[stderr]") \(line)")
            if logRing.count > 80 { logRing.removeFirst(logRing.count - 80) }
        }
        if isStdout, !readyDelivered, let url = NextOriginGuard.parseListeningURL(from: line) {
            readyDelivered = true
            bootTimer?.cancel()
            bootTimer = nil
            let cb = onReady
            DispatchQueue.main.async { cb?(url) }
        }
    }

    private func drainActivePipesLocked() {
        if let outSrc = stdoutSource, stdoutReadFD >= 0 {
            drainPipeLocked(fd: stdoutReadFD, isStdout: true, source: outSrc)
        }
        if let errSrc = stderrSource, stderrReadFD >= 0 {
            drainPipeLocked(fd: stderrReadFD, isStdout: false, source: errSrc)
        }
    }

    private func isProcessGroupAlive(_ pgid: pid_t) -> Bool {
        guard pgid > 0 else { return false }
        if kill(-pgid, 0) == 0 { return true }
        return errno == EPERM
    }

    private func handleProcessExitLocked(expectedPid: pid_t, preReapedStatus: Int32? = nil) {
        guard childPid == expectedPid else { return }
        let pgid = childPgid > 0 ? childPgid : expectedPid
        var status: Int32 = preReapedStatus ?? 0
        let parentAlreadyReaped: Bool
        if preReapedStatus != nil {
            parentAlreadyReaped = true
        } else {
            let waited = waitpid(expectedPid, &status, WNOHANG)
            parentAlreadyReaped = (waited == expectedPid || (waited == -1 && errno == ECHILD))
        }

        childPid = 0
        childPgid = 0
        bootTimer?.cancel()
        bootTimer = nil
        exitSource?.cancel()
        exitSource = nil

        drainActivePipesLocked()

        terminateProcessGroupLocked(
            pgid: pgid,
            parentPid: expectedPid,
            parentAlreadyReaped: parentAlreadyReaped,
            status: &status,
            graceSeconds: graceTimeoutSeconds
        )

        drainActivePipesLocked()
        teardownSourcesLocked()

        guard !isStopping else { return }
        let exitDesc: String
        if (status & 0x7f) == 0 {
            exitDesc = "退出码 \((status >> 8) & 0xff)"
        } else {
            exitDesc = "收到信号 \(status & 0x7f)"
        }
        let reason = readyDelivered
            ? "Studio Next 本地引擎意外退出（\(exitDesc)）"
            : "Studio Next 本地引擎启动失败（\(exitDesc)）"
        deliverFailure(reason, logs: snapshotLogs())
    }

    private func terminateActiveProcessGroupLocked() {
        let pid = childPid
        let pgid = childPgid > 0 ? childPgid : pid
        guard pgid > 0 else { return }
        childPid = 0
        childPgid = 0
        var ignoredStatus: Int32 = 0
        terminateProcessGroupLocked(
            pgid: pgid,
            parentPid: pid,
            parentAlreadyReaped: pid <= 0,
            status: &ignoredStatus,
            graceSeconds: graceTimeoutSeconds
        )
    }

    private func terminateProcessGroupLocked(
        pgid: pid_t,
        parentPid: pid_t,
        parentAlreadyReaped: Bool,
        status: inout Int32,
        graceSeconds: TimeInterval
    ) {
        guard pgid > 0 else { return }
        var reaped = parentAlreadyReaped
        guard !reaped || isProcessGroupAlive(pgid) else { return }

        _ = kill(-pgid, SIGTERM)

        let deadline = Date().addingTimeInterval(max(0.05, graceSeconds))
        while Date() < deadline {
            if !reaped && parentPid > 0 {
                let result = waitpid(parentPid, &status, WNOHANG)
                if result == parentPid || (result == -1 && errno == ECHILD) {
                    reaped = true
                }
            }
            if reaped && !isProcessGroupAlive(pgid) { return }
            usleep(25_000)
        }

        if !reaped || isProcessGroupAlive(pgid) {
            _ = kill(-pgid, SIGKILL)
            let killDeadline = Date().addingTimeInterval(0.5)
            while Date() < killDeadline {
                if !reaped && parentPid > 0 {
                    let result = waitpid(parentPid, &status, WNOHANG)
                    if result == parentPid || (result == -1 && errno == ECHILD) {
                        reaped = true
                    }
                }
                if reaped && !isProcessGroupAlive(pgid) { break }
                usleep(10_000)
            }
        }
    }

    private func teardownSourcesLocked() {
        exitSource?.cancel(); exitSource = nil
        stdoutSource?.cancel(); stdoutSource = nil
        stderrSource?.cancel(); stderrSource = nil
        stdoutReadFD = -1
        stderrReadFD = -1
    }

    private func snapshotLogs() -> String {
        logRing.isEmpty ? "（无额外日志输出）" : logRing.joined(separator: "\n")
    }

    private func notifyFailure(_ message: String) {
        deliverFailure(message, logs: queue.sync { snapshotLogs() })
    }

    private func deliverFailure(_ message: String, logs: String) {
        let cb = onFailure
        DispatchQueue.main.async { cb?(message, logs) }
    }
}

// MARK: - Warm Archival Splash View

private final class ArchivalSplashView: NSView {
    private let card = NSView()
    private let iconView = NSImageView()
    private let titleLabel = NSTextField(labelWithString: "DataClinic Next")
    private let subtitleLabel = NSTextField(labelWithString: "极速本地可视化治数工作台 · SolidJS + L1 缓存引擎")
    private let spinner = NSProgressIndicator()
    private let statusLabel = NSTextField(labelWithString: "正在唤醒本地治数引擎…")
    private let errorLabel = NSTextField(wrappingLabelWithString: "")
    private let retryButton = NSButton(title: "重试启动", target: nil, action: nil)
    private let pickRootButton = NSButton(title: "选择项目目录…", target: nil, action: nil)
    private let buttonRow = NSStackView()

    var onRetry: (() -> Void)?
    var onPickRoot: (() -> Void)?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        setup()
        applyColors()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyColors()
    }

    private func setup() {
        card.translatesAutoresizingMaskIntoConstraints = false
        card.wantsLayer = true
        card.layer?.cornerRadius = 14
        card.layer?.borderWidth = 1
        addSubview(card)

        iconView.image = NSApp.applicationIconImage
        iconView.imageScaling = .scaleProportionallyUpOrDown
        iconView.translatesAutoresizingMaskIntoConstraints = false

        titleLabel.font = NSFont.systemFont(ofSize: 21, weight: .bold)
        subtitleLabel.font = NSFont.systemFont(ofSize: 13, weight: .regular)
        statusLabel.font = NSFont.systemFont(ofSize: 13, weight: .medium)
        errorLabel.font = NSFont.monospacedSystemFont(ofSize: 11.5, weight: .regular)
        errorLabel.isHidden = true
        errorLabel.preferredMaxLayoutWidth = 420

        spinner.style = .spinning
        spinner.controlSize = .small

        retryButton.bezelStyle = .rounded
        retryButton.keyEquivalent = "\r"
        retryButton.target = self
        retryButton.action = #selector(retryTapped)

        pickRootButton.bezelStyle = .rounded
        pickRootButton.target = self
        pickRootButton.action = #selector(pickRootTapped)

        buttonRow.orientation = .horizontal
        buttonRow.spacing = 10
        buttonRow.addArrangedSubview(pickRootButton)
        buttonRow.addArrangedSubview(retryButton)
        buttonRow.isHidden = true

        let row = NSStackView(views: [spinner, statusLabel])
        row.orientation = .horizontal
        row.alignment = .centerY
        row.spacing = 8

        let stack = NSStackView(views: [iconView, titleLabel, subtitleLabel, row, errorLabel, buttonRow])
        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 10
        card.addSubview(stack)

        NSLayoutConstraint.activate([
            card.centerXAnchor.constraint(equalTo: centerXAnchor),
            card.centerYAnchor.constraint(equalTo: centerYAnchor),
            card.widthAnchor.constraint(equalToConstant: 480),
            iconView.widthAnchor.constraint(equalToConstant: 56),
            iconView.heightAnchor.constraint(equalToConstant: 56),
            stack.topAnchor.constraint(equalTo: card.topAnchor, constant: 28),
            stack.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -28),
            stack.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 28),
            stack.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -28),
        ])
    }

    private func applyColors() {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        layer?.backgroundColor = (isDark
            ? NSColor(srgbRed: 21/255, green: 20/255, blue: 18/255, alpha: 1)
            : NSColor(srgbRed: 244/255, green: 241/255, blue: 234/255, alpha: 1)).cgColor
        card.layer?.backgroundColor = (isDark
            ? NSColor(srgbRed: 30/255, green: 28/255, blue: 25/255, alpha: 1)
            : NSColor(srgbRed: 251/255, green: 250/255, blue: 246/255, alpha: 1)).cgColor
        card.layer?.borderColor = (isDark
            ? NSColor(srgbRed: 50/255, green: 46/255, blue: 41/255, alpha: 1)
            : NSColor(srgbRed: 228/255, green: 223/255, blue: 211/255, alpha: 1)).cgColor
        titleLabel.textColor = isDark ? .white : NSColor(srgbRed: 28/255, green: 26/255, blue: 23/255, alpha: 1)
        subtitleLabel.textColor = isDark ? .lightGray : NSColor(srgbRed: 114/255, green: 108/255, blue: 97/255, alpha: 1)
        statusLabel.textColor = NSColor(srgbRed: 38/255, green: 132/255, blue: 120/255, alpha: 1)
        errorLabel.textColor = NSColor(srgbRed: 201/255, green: 70/255, blue: 61/255, alpha: 1)
    }

    func showLoading(_ msg: String) {
        statusLabel.stringValue = msg
        spinner.startAnimation(nil)
        errorLabel.isHidden = true
        buttonRow.isHidden = true
    }

    func showError(_ summary: String, details: String) {
        spinner.stopAnimation(nil)
        statusLabel.stringValue = summary
        errorLabel.stringValue = details.isEmpty ? "请确认已完成依赖安装与 studio-next 构建。" : details
        errorLabel.isHidden = false
        buttonRow.isHidden = false
    }

    @objc private func retryTapped() { onRetry?() }
    @objc private func pickRootTapped() { onPickRoot?() }
}

// MARK: - Native Save & MCP Status Toast

private final class NextToastView: NSView {
    private let messageLabel = NSTextField(labelWithString: "")
    private let revealButton = NSButton(title: "在访达中显示", target: nil, action: nil)
    private let dismissButton = NSButton(title: "×", target: nil, action: nil)
    private var savedURL: URL?
    private var hideWorkItem: DispatchWorkItem?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.cornerRadius = 10
        layer?.borderWidth = 1
        isHidden = true

        messageLabel.font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
        messageLabel.lineBreakMode = .byTruncatingMiddle
        messageLabel.maximumNumberOfLines = 2
        messageLabel.preferredMaxLayoutWidth = 420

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
            messageLabel.widthAnchor.constraint(lessThanOrEqualToConstant: 420),
        ])
        applyColors()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyColors()
    }

    private func applyColors() {
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        layer?.backgroundColor = (isDark
            ? NSColor(srgbRed: 30/255, green: 28/255, blue: 25/255, alpha: 0.98)
            : NSColor(srgbRed: 251/255, green: 250/255, blue: 246/255, alpha: 0.98)).cgColor
        layer?.borderColor = NSColor(srgbRed: 38/255, green: 132/255, blue: 120/255, alpha: 1).cgColor
        messageLabel.textColor = isDark ? .white : NSColor(srgbRed: 28/255, green: 26/255, blue: 23/255, alpha: 1)
        dismissButton.contentTintColor = isDark ? .lightGray : NSColor(srgbRed: 114/255, green: 108/255, blue: 97/255, alpha: 1)
    }

    func showSavedFile(_ url: URL) {
        savedURL = url
        revealButton.isHidden = false
        show(message: "已保存 \(url.lastPathComponent)", duration: 6)
    }

    func showStatus(_ message: String, duration: TimeInterval = 9) {
        savedURL = nil
        revealButton.isHidden = true
        show(message: message, duration: duration)
    }

    private func show(message: String, duration: TimeInterval) {
        hideWorkItem?.cancel()
        messageLabel.stringValue = message
        alphaValue = 1.0
        isHidden = false
        let item = DispatchWorkItem { [weak self] in self?.dismiss() }
        hideWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + duration, execute: item)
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
        if let url = savedURL { NSWorkspace.shared.activateFileViewerSelecting([url]) }
        dismiss()
    }

    @objc private func dismissTapped() { dismiss() }
}

// MARK: - App Delegate

private final class DataClinicNextAppDelegate: NSObject,
    NSApplicationDelegate,
    NSWindowDelegate,
    WKNavigationDelegate,
    WKUIDelegate,
    WKScriptMessageHandler,
    WKScriptMessageHandlerWithReply,
    WKDownloadDelegate
{
    private static let maxDownloadBytes = 100 * 1024 * 1024
    private static let maxDownloadBase64Chars = 140 * 1024 * 1024

    private static let nativeBridgeScript = """
    (function() {
      if (window.__dataclinicNativeBridgeInstalled) return;
      window.__dataclinicNativeBridgeInstalled = true;

      var MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
      var pendingBlobUrls = Object.create(null);
      var deferredRevokes = Object.create(null);

      var origRevokeObjectURL = URL.revokeObjectURL;
      if (typeof origRevokeObjectURL === "function") {
        URL.revokeObjectURL = function(url) {
          if (typeof url === "string" && pendingBlobUrls[url] > 0) {
            deferredRevokes[url] = true;
            return;
          }
          return origRevokeObjectURL.apply(this, arguments);
        };
      }

      function retainBlobUrl(url) {
        pendingBlobUrls[url] = (pendingBlobUrls[url] || 0) + 1;
      }

      function releaseBlobUrl(url) {
        if (!pendingBlobUrls[url]) return;
        pendingBlobUrls[url] -= 1;
        if (pendingBlobUrls[url] <= 0) {
          delete pendingBlobUrls[url];
          if (deferredRevokes[url]) {
            delete deferredRevokes[url];
            if (typeof origRevokeObjectURL === "function") {
              try { origRevokeObjectURL.call(URL, url); } catch (_) {}
            }
          }
        }
      }

      function dispatchSaveEvent(detail) {
        try {
          if (typeof CustomEvent === "function" && typeof window.dispatchEvent === "function") {
            window.dispatchEvent(new CustomEvent("dataclinic:save-result", { detail: detail }));
          }
        } catch (_) {}
      }

      function readBlobAsBase64(blob) {
        return new Promise(function(resolve, reject) {
          var reader = new FileReader();
          var settled = false;
          reader.onload = function() {
            if (settled) return;
            settled = true;
            if (reader.error) {
              reject(new Error("READ_FAILED"));
              return;
            }
            if (typeof reader.result !== "string") {
              reject(new Error("READ_INVALID_RESULT"));
              return;
            }
            var comma = reader.result.indexOf(",");
            if (comma < 0) {
              reject(new Error("READ_MALFORMED_DATA_URL"));
              return;
            }
            var base64 = reader.result.slice(comma + 1);
            if (blob.size > 0 && base64.length === 0) {
              reject(new Error("READ_EMPTY_PAYLOAD"));
              return;
            }
            resolve({ base64: base64, byteLength: blob.size });
          };
          reader.onerror = function() {
            if (settled) return;
            settled = true;
            reject(new Error("READ_FAILED"));
          };
          reader.onabort = function() {
            if (settled) return;
            settled = true;
            reject(new Error("READ_ABORTED"));
          };
          try {
            reader.readAsDataURL(blob);
          } catch (err) {
            if (settled) return;
            settled = true;
            reject(err || new Error("READ_FAILED"));
          }
        });
      }

      function postSaveMessage(payload) {
        return Promise.resolve(
          window.webkit.messageHandlers.dataclinicSaveFile.postMessage(payload)
        );
      }

      function saveBlob(blob, filename, notifyNativeError) {
        if (!blob || typeof blob.size !== "number") {
          var invalidBlobErr = { status: "error", filename: filename, error: "READ_INVALID_BLOB" };
          dispatchSaveEvent(invalidBlobErr);
          if (!notifyNativeError) return Promise.resolve(invalidBlobErr);
          return postSaveMessage({ filename: filename, error: "READ_INVALID_BLOB" }).then(
            function() { return invalidBlobErr; },
            function() { return invalidBlobErr; }
          );
        }
        if (blob.size > MAX_DOWNLOAD_BYTES) {
          var tooLargeErr = { status: "error", filename: filename, error: "FILE_TOO_LARGE" };
          dispatchSaveEvent(tooLargeErr);
          if (!notifyNativeError) return Promise.resolve(tooLargeErr);
          return postSaveMessage({ filename: filename, error: "FILE_TOO_LARGE" }).then(
            function() { return tooLargeErr; },
            function() { return tooLargeErr; }
          );
        }
        var encodedPromise = readBlobAsBase64(blob);
        return encodedPromise.then(
          function(encoded) {
            return postSaveMessage({
              filename: filename,
              base64: encoded.base64,
              byteLength: encoded.byteLength
            }).then(
              function(result) {
                var normalized = (result && typeof result === "object")
                  ? result
                  : { status: "saved", filename: filename };
                dispatchSaveEvent(normalized);
                return normalized;
              },
              function(nativeErr) {
                var msg = String(nativeErr && nativeErr.message ? nativeErr.message : nativeErr || "SAVE_FAILED");
                var errDetail = { status: "error", filename: filename, error: msg };
                dispatchSaveEvent(errDetail);
                return errDetail;
              }
            );
          },
          function(readErr) {
            var code = String(readErr && readErr.message ? readErr.message : readErr || "READ_FAILED");
            var errDetail = { status: "error", filename: filename, error: code };
            dispatchSaveEvent(errDetail);
            if (!notifyNativeError) return Promise.resolve(errDetail);
            return postSaveMessage({
              filename: filename,
              error: code
            }).then(
              function() { return errDetail; },
              function() { return errDetail; }
            );
          }
        );
      }

      function saveBlobUrl(href, filename) {
        retainBlobUrl(href);
        return fetch(href)
          .then(function(res) {
            if (!res || res.ok === false) {
              throw new Error("FETCH_FAILED_" + (res && typeof res.status === "number" ? res.status : "UNKNOWN"));
            }
            return res.blob();
          })
          .then(
            function(blob) {
              releaseBlobUrl(href);
              return saveBlob(blob, filename, true);
            },
            function(err) {
              releaseBlobUrl(href);
              var code = String(err && err.message ? err.message : err || "READ_FAILED");
              var errDetail = { status: "error", filename: filename, error: code };
              dispatchSaveEvent(errDetail);
              return postSaveMessage({
                filename: filename,
                error: code
              }).then(
                function() { return errDetail; },
                function() { return errDetail; }
              );
            }
          );
      }

      window.__dataclinicSaveBlobUrl = saveBlobUrl;
      window.__dataclinicSaveBlob = function(blob, filename) {
        return saveBlob(blob, filename, false);
      };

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
            window.__dataclinicLastSavePromise = saveBlobUrl(href, filename);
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
    private var splashView: ArchivalSplashView!
    private var toastView: NextToastView!
    private let processManager = NextServerProcessManager()
    private var studioNextRoot: URL?
    private var studioURL: URL?
    private var boundPort: Int?
    private var loadedOnce = false
    private var downloadDestinations: [ObjectIdentifier: URL] = [:]
    private var signalSources: [DispatchSourceSignal] = []
    private var mcpMonitorTimer: Timer?
    private var mcpProbeInFlight = false
    private var activeMcpCount = 0
    private var completedInitialMcpProbe = false
    private var terminationPromptInFlight = false
    private var allowTermination = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenus()
        buildWindow()
        installSignalHandlers()
        startMcpProcessMonitor()

        processManager.onReady = { [weak self] url in
            self?.studioURL = url
            self?.boundPort = url.port
            self?.splashView.showLoading("引擎已就绪，正在载入工作台…")
            self?.webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
        }
        processManager.onFailure = { [weak self] summary, logs in
            self?.studioURL = nil
            self?.boundPort = nil
            self?.webView.isHidden = true
            self?.splashView.isHidden = false
            self?.splashView.showError(summary, details: logs)
        }

        if #available(macOS 14.0, *) { NSApp.activate() } else { NSApp.activate(ignoringOtherApps: true) }
        window.makeKeyAndOrderFront(nil)
        boot()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if allowTermination { return true }
        presentTerminationConfirmation { [weak self, weak sender] confirmed in
            guard let self, let sender, confirmed else { return }
            self.allowTermination = true
            sender.performClose(nil)
        }
        return false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if allowTermination { return .terminateNow }
        if terminationPromptInFlight { return .terminateCancel }
        presentTerminationConfirmation { [weak self] confirmed in
            if confirmed { self?.allowTermination = true }
            sender.reply(toApplicationShouldTerminate: confirmed)
        }
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        mcpMonitorTimer?.invalidate()
        mcpMonitorTimer = nil
        webView?.configuration.userContentController.removeScriptMessageHandler(
            forName: "dataclinicSaveFile",
            contentWorld: .page
        )
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "dataclinicPrint")
        processManager.stop()
    }

    private func installSignalHandlers() {
        for sig in [SIGINT, SIGTERM] {
            signal(sig, SIG_IGN)
            let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            src.setEventHandler { [weak self] in
                self?.allowTermination = true
                NSApp.terminate(nil)
            }
            src.resume()
            signalSources.append(src)
        }
    }

    private func startMcpProcessMonitor() {
        mcpMonitorTimer?.invalidate()
        pollMcpProcesses()
        let timer = Timer(timeInterval: 4.0, repeats: true) { [weak self] _ in
            self?.pollMcpProcesses()
        }
        RunLoop.main.add(timer, forMode: .common)
        mcpMonitorTimer = timer
    }

    private func resetMcpProcessMonitor() {
        activeMcpCount = 0
        completedInitialMcpProbe = false
        pollMcpProcesses()
    }

    private func pollMcpProcesses() {
        guard !mcpProbeInFlight, let nextRoot = studioNextRoot else { return }
        let repoRoot = nextRoot.deletingLastPathComponent()
        mcpProbeInFlight = true
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let count = McpProcessMonitor.activeCount(repoRoot: repoRoot)
            DispatchQueue.main.async {
                guard let self else { return }
                self.mcpProbeInFlight = false
                let previous = self.activeMcpCount
                let wasInitialProbe = self.completedInitialMcpProbe
                self.activeMcpCount = count
                self.completedInitialMcpProbe = true
                guard count != previous || !wasInitialProbe else { return }
                if count > previous {
                    let started = count - previous
                    self.toastView.showStatus("检测到 \(started) 个外部 MCP 服务已拉起；连接由 AI 客户端管理。")
                } else if count < previous {
                    self.toastView.showStatus("检测到外部 MCP 服务已停止，当前剩余 \(count) 个。")
                }
            }
        }
    }

    private func presentTerminationConfirmation(completion: @escaping (Bool) -> Void) {
        guard !terminationPromptInFlight else {
            completion(false)
            return
        }
        terminationPromptInFlight = true
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "关闭 DataClinic Next？"
        let mcpStatus = activeMcpCount > 0
            ? "当前检测到 \(activeMcpCount) 个外部 MCP 服务正在运行。"
            : "当前未检测到外部 MCP 进程。"
        alert.informativeText = """
        \(mcpStatus)

        关闭应用会停止本地 Studio 工作台。MCP 由 AI 客户端独立拉起与关闭；若客户端仍保持连接，关闭本应用不会断开或终止该连接。
        """
        alert.addButton(withTitle: "关闭工作台")
        alert.addButton(withTitle: "取消")
        if #available(macOS 11.0, *), let destructiveButton = alert.buttons.first {
            destructiveButton.hasDestructiveAction = true
        }
        let handler: (NSApplication.ModalResponse) -> Void = { [weak self] response in
            self?.terminationPromptInFlight = false
            completion(response == .alertFirstButtonReturn)
        }
        if window.isVisible {
            alert.beginSheetModal(for: window, completionHandler: handler)
        } else {
            handler(alert.runModal())
        }
    }

    private func boot() {
        processManager.stop()
        loadedOnce = false
        studioURL = nil
        boundPort = nil
        splashView.isHidden = false
        webView.isHidden = true
        splashView.showLoading("正在定位项目目录…")

        if let root = studioNextRoot ?? StudioNextDiscovery.discoverRoot() {
            studioNextRoot = root
            startBackend(in: root)
            return
        }

        splashView.showLoading("请选择 studio-next 或项目根目录…")
        StudioNextDiscovery.promptForRoot(parentWindow: window) { [weak self] selected in
            guard let self else { return }
            if let selected {
                self.studioNextRoot = selected
                self.startBackend(in: selected)
            } else {
                self.splashView.showError("未找到 studio-next 目录", details: "请点击下方「选择项目目录…」或通过 DATACLINIC_ROOT 指定路径。")
            }
        }
    }

    private func startBackend(in root: URL) {
        resetMcpProcessMonitor()
        let repoNodeModules = root.deletingLastPathComponent().appendingPathComponent("node_modules")
        let nextNodeModules = root.appendingPathComponent("node_modules")
        if !FileManager.default.fileExists(atPath: repoNodeModules.path) &&
           !FileManager.default.fileExists(atPath: nextNodeModules.path) {
            splashView.showError(
                "项目目录缺少 node_modules 依赖",
                details: "请先在 DataClinic 根目录执行 npm install，随后点击「重试启动」。"
            )
            return
        }

        guard let nodeBin = NodeDiscovery.discoverNodeBinary() else {
            splashView.showError("未找到 Node.js 运行时", details: "请安装 Node.js 22.5+ 或设置 DATACLINIC_NODE_BIN。")
            return
        }

        splashView.showLoading("正在启动本地极速治数网关…")
        processManager.start(nodeBinary: nodeBin, studioNextRoot: root)
    }

    private func buildWindow() {
        let visible = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1380, height: 860)
        let rect = NSRect(
            x: 0, y: 0,
            width: min(1380, max(980, floor(visible.width - 24))),
            height: min(860, max(660, floor(visible.height - 24)))
        )
        window = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "DataClinic Next — 本地可视化治数工作台"
        window.minSize = NSSize(width: 960, height: 640)
        window.collectionBehavior.insert(.fullScreenPrimary)
        window.center()
        window.delegate = self

        let container = NSView(frame: rect)
        container.autoresizingMask = [.width, .height]
        window.contentView = container

        let userContent = WKUserContentController()
        let bridgeScript = WKUserScript(
            source: Self.nativeBridgeScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        userContent.addUserScript(bridgeScript)
        userContent.addScriptMessageHandler(self, contentWorld: .page, name: "dataclinicSaveFile")
        userContent.add(self, name: "dataclinicPrint")

        let cfg = WKWebViewConfiguration()
        cfg.userContentController = userContent
        cfg.websiteDataStore = .default()
        webView = WKWebView(frame: container.bounds, configuration: cfg)
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.isHidden = true
        container.addSubview(webView)

        splashView = ArchivalSplashView(frame: container.bounds)
        splashView.translatesAutoresizingMaskIntoConstraints = false
        splashView.onRetry = { [weak self] in self?.boot() }
        splashView.onPickRoot = { [weak self] in self?.pickStudioNextRootAndRestart() }
        container.addSubview(splashView)

        toastView = NextToastView(frame: .zero)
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

    private func buildMenus() {
        let mainMenu = NSMenu()

        let appItem = NSMenuItem()
        let appMenu = NSMenu(title: "DataClinic Next")
        let aboutItem = NSMenuItem(title: "关于 DataClinic Next", action: #selector(showAboutPanel), keyEquivalent: "")
        aboutItem.target = self
        appMenu.addItem(aboutItem)
        appMenu.addItem(.separator())
        appMenu.addItem(NSMenuItem(title: "退出 DataClinic Next", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        appItem.submenu = appMenu
        mainMenu.addItem(appItem)

        let fileItem = NSMenuItem()
        let fileMenu = NSMenu(title: "文件")
        let printItem = NSMenuItem(title: "打印当前页面…", action: #selector(printCurrentPage), keyEquivalent: "p")
        printItem.target = self
        fileMenu.addItem(printItem)

        let openRuns = NSMenuItem(title: "在访达中打开 runs 目录", action: #selector(openRunsDir), keyEquivalent: "o")
        openRuns.keyEquivalentModifierMask = [.command, .shift]
        openRuns.target = self
        fileMenu.addItem(openRuns)

        fileMenu.addItem(.separator())
        let pickRoot = NSMenuItem(title: "重新选择项目目录…", action: #selector(pickStudioNextRootAndRestart), keyEquivalent: "")
        pickRoot.target = self
        fileMenu.addItem(pickRoot)

        fileMenu.addItem(.separator())
        fileMenu.addItem(NSMenuItem(title: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w"))
        fileItem.submenu = fileMenu
        mainMenu.addItem(fileItem)

        let editItem = NSMenuItem()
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
        editItem.submenu = editMenu
        mainMenu.addItem(editItem)

        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "视图")
        let reload = NSMenuItem(title: "重新加载", action: #selector(reloadPage), keyEquivalent: "r")
        reload.target = self
        viewMenu.addItem(reload)

        viewMenu.addItem(.separator())

        let presenter = NSMenuItem(title: "演播大屏模式", action: #selector(togglePresenter), keyEquivalent: "p")
        presenter.keyEquivalentModifierMask = [.command, .shift]
        presenter.target = self
        viewMenu.addItem(presenter)

        let theme = NSMenuItem(title: "切换亮/暗主题", action: #selector(toggleTheme), keyEquivalent: "d")
        theme.keyEquivalentModifierMask = [.command, .shift]
        theme.target = self
        viewMenu.addItem(theme)

        viewMenu.addItem(.separator())

        let fs = NSMenuItem(title: "进入全屏", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fs.keyEquivalentModifierMask = [.command, .control]
        viewMenu.addItem(fs)
        viewItem.submenu = viewMenu
        mainMenu.addItem(viewItem)

        NSApp.mainMenu = mainMenu
    }

    @objc private func showAboutPanel() {
        let version = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "0.4.1"
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = "DataClinic Next v\(version)"
        alert.informativeText = "极速本地可视化治数工作台（SolidJS + L1 缓存网关）。\n全部计算与存储仅在本机回环端口运行，关闭窗口即自动回收后台进程。"
        alert.addButton(withTitle: "确定")
        alert.beginSheetModal(for: window, completionHandler: nil)
    }

    @objc private func openRunsDir() {
        guard let root = studioNextRoot else { return }
        let runsURL = root.deletingLastPathComponent().appendingPathComponent("runs", isDirectory: true)
        try? FileManager.default.createDirectory(at: runsURL, withIntermediateDirectories: true)
        NSWorkspace.shared.open(runsURL)
    }

    @objc private func pickStudioNextRootAndRestart() {
        StudioNextDiscovery.promptForRoot(parentWindow: window) { [weak self] selected in
            guard let self, let selected else { return }
            self.studioNextRoot = selected
            self.boot()
        }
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

    @objc private func reloadPage() {
        if let url = studioURL { webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)) }
        else { boot() }
    }

    @objc private func togglePresenter() {
        webView.evaluateJavaScript("document.getElementById('presenter-toggle')?.click();", completionHandler: nil)
    }

    @objc private func toggleTheme() {
        webView.evaluateJavaScript("document.getElementById('theme-toggle')?.click();", completionHandler: nil)
    }

    // MARK: WKNavigationDelegate & WKUIDelegate

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, NextOriginGuard.isAllowedURL(url, boundPort: boundPort) else {
            decisionHandler(.cancel)
            return
        }
        decisionHandler(action.shouldPerformDownload ? .download : .allow)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if let url = response.response.url, !NextOriginGuard.isAllowedURL(url, boundPort: boundPort) {
            decisionHandler(.cancel)
            return
        }
        if !response.canShowMIMEType { decisionHandler(.download); return }
        if let http = response.response as? HTTPURLResponse,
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
        guard !loadedOnce else { return }
        loadedOnce = true
        webView.isHidden = false
        splashView.isHidden = true
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if let url = studioURL {
            webView.load(URLRequest(url: url))
        }
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canCreateDirectories = false
        var types: [UTType] = [.commaSeparatedText, .tabSeparatedText, .json]
        for ext in ["csv", "xlsx", "xls", "tsv", "jsonl", "ndjson", "parquet"] {
            if let ut = UTType(filenameExtension: ext), !types.contains(ut) { types.append(ut) }
        }
        panel.allowedContentTypes = types
        panel.beginSheetModal(for: window) { resp in
            completionHandler(resp == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = "DataClinic Next"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = "DataClinic Next"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { response in
            completionHandler(response == .alertFirstButtonReturn)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let alert = NSAlert()
        alert.messageText = "DataClinic Next"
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

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url, NextOriginGuard.isAllowedURL(url, boundPort: boundPort) {
            webView.load(navigationAction.request)
        }
        return nil
    }

    // MARK: WKScriptMessageHandler / WKScriptMessageHandlerWithReply (Native Blob Save & Print Bridge)

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "dataclinicPrint" {
            printCurrentPage()
        }
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard message.name == "dataclinicSaveFile",
              let payload = message.body as? [String: Any] else {
            replyHandler(nil, "无效的保存请求。")
            return
        }

        let rawName = (payload["filename"] as? String) ?? "dataclinic-export"
        let safeName = sanitizeFilename(rawName)

        if let errCode = payload["error"] as? String {
            let reason = formatBridgeError(errCode)
            showSimpleAlert(title: "保存文件失败", message: reason, style: .warning)
            replyHandler(nil, reason)
            return
        }

        guard let base64 = payload["base64"] as? String else {
            let reason = "未收到有效的文件数据，已中止保存。"
            showSimpleAlert(title: "保存文件失败", message: reason, style: .warning)
            replyHandler(nil, reason)
            return
        }

        let expectedBytes = (payload["byteLength"] as? NSNumber)?.intValue
        if let expectedBytes, (expectedBytes < 0 || expectedBytes > Self.maxDownloadBytes) {
            let reason = "导出文件超过 100 MB 桌面直存上限，请从运行目录直接获取。"
            showSimpleAlert(title: "保存文件失败", message: reason, style: .warning)
            replyHandler(nil, reason)
            return
        }

        guard base64.utf8.count <= Self.maxDownloadBase64Chars else {
            let reason = "导出文件超过 100 MB 桌面直存上限，请从运行目录直接获取。"
            showSimpleAlert(title: "保存文件失败", message: reason, style: .warning)
            replyHandler(nil, reason)
            return
        }

        if base64.isEmpty && expectedBytes != 0 {
            let reason = "导出文件内容为空或读取失败，已中止保存以避免写入空文件。"
            showSimpleAlert(title: "保存文件失败", message: reason, style: .warning)
            replyHandler(nil, reason)
            return
        }

        guard let data = Data(base64Encoded: base64) else {
            let reason = "导出文件 Base64 解码失败，已中止保存以避免写入损坏文件。"
            showSimpleAlert(title: "保存文件失败", message: reason, style: .warning)
            replyHandler(nil, reason)
            return
        }

        if !base64.isEmpty && data.isEmpty {
            let reason = "导出文件解码结果为空，已中止保存以避免写入空文件。"
            showSimpleAlert(title: "保存文件失败", message: reason, style: .warning)
            replyHandler(nil, reason)
            return
        }

        if let expectedBytes, data.count != expectedBytes {
            let reason = "导出文件字节数校验不一致（预期 \(expectedBytes) 字节，实际 \(data.count) 字节），已中止保存。"
            showSimpleAlert(title: "保存文件失败", message: reason, style: .warning)
            replyHandler(nil, reason)
            return
        }

        guard data.count <= Self.maxDownloadBytes else {
            let reason = "导出文件超过 100 MB 桌面直存上限，请从运行目录直接获取。"
            showSimpleAlert(title: "保存文件失败", message: reason, style: .warning)
            replyHandler(nil, reason)
            return
        }

        presentSavePanel(suggestedFilename: safeName) { [weak self] destinationURL in
            guard let destinationURL else {
                replyHandler(["status": "cancelled", "filename": safeName], nil)
                return
            }
            guard let self else {
                replyHandler(nil, "窗口已关闭，保存已取消。")
                return
            }
            do {
                try data.write(to: destinationURL, options: .atomic)
                self.toastView.showSavedFile(destinationURL)
                replyHandler([
                    "status": "saved",
                    "filename": destinationURL.lastPathComponent,
                    "bytes": data.count,
                ], nil)
            } catch {
                let errMsg = error.localizedDescription
                self.showSimpleAlert(title: "写入文件失败", message: errMsg, style: .warning)
                replyHandler(nil, errMsg)
            }
        }
    }

    private func formatBridgeError(_ errCode: String) -> String {
        switch errCode {
        case "FILE_TOO_LARGE":
            return "导出文件超过 100 MB 桌面直存上限，请从运行目录直接获取。"
        case "READ_FAILED":
            return "读取导出文件失败（FileReader 错误），未写入目标文件。"
        case "READ_ABORTED":
            return "读取导出文件已中断，未写入目标文件。"
        case "READ_EMPTY_PAYLOAD", "READ_INVALID_RESULT", "READ_MALFORMED_DATA_URL", "READ_INVALID_BLOB":
            return "导出文件内容为空或格式损坏（\(errCode)），已中止保存。"
        default:
            return "读取导出内容失败：\(errCode)"
        }
    }

    // MARK: WKDownloadDelegate

    func download(
        _ download: WKDownload,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        decisionHandler: @escaping (WKDownload.RedirectPolicy) -> Void
    ) {
        guard let url = request.url,
              NextOriginGuard.isAllowedLoopbackHTTPURL(url, boundPort: boundPort) else {
            downloadDestinations.removeValue(forKey: ObjectIdentifier(download))
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        if let url = response.url, !NextOriginGuard.isAllowedURL(url, boundPort: boundPort) {
            completionHandler(nil)
            return
        }
        let safeName = sanitizeFilename(suggestedFilename)
        presentSavePanel(suggestedFilename: safeName) { [weak self] destinationURL in
            if let destinationURL {
                self?.downloadDestinations[ObjectIdentifier(download)] = destinationURL
            }
            completionHandler(destinationURL)
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        if let dest = downloadDestinations.removeValue(forKey: ObjectIdentifier(download)) {
            toastView.showSavedFile(dest)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloadDestinations.removeValue(forKey: ObjectIdentifier(download))
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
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
private let delegate = DataClinicNextAppDelegate()
app.delegate = delegate
app.run()
