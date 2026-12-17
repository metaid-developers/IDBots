import AVFoundation
import Capacitor
import CoreLocation
import Photos
import UIKit
import UniformTypeIdentifiers

@objc(NativeCapabilitiesPlugin)
public class NativeCapabilitiesPlugin: CAPPlugin, CAPBridgedPlugin, UIImagePickerControllerDelegate, UINavigationControllerDelegate, UIDocumentPickerDelegate, CLLocationManagerDelegate {
    public let identifier = "NativeCapabilitiesPlugin"
    public let jsName = "NativeCapabilities"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "pickPhoto", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pickFiles", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareArtifact", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveMedia", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSecureScreen", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "haptic", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getLocationPermission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getCurrentLocation", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openLocationSettings", returnType: CAPPluginReturnPromise),
    ]

    private let maxFileBytes = 25 * 1024 * 1024
    private var photoCall: CAPPluginCall?
    private var filesCall: CAPPluginCall?
    /// Guards the two collections below: picker callbacks write them on the
    /// main thread while `readFile`/`readFileChunk` read them on plugin queues.
    private let pickedFilesLock = NSLock()
    private var temporaryCameraFiles: [String: URL] = [:]
    /// `file://` URLs the user picked in this session (photo library, document
    /// picker). They are not camera temporaries, but they are just as much
    /// user-consented input, so `readFile` may load them by path.
    private var pickedFileUrls: Set<String> = []
    private var readyImpactGenerator: UIImpactFeedbackGenerator?
    private var locationManager: CLLocationManager?
    private var pendingLocationCalls: [CAPPluginCall] = []
    private var pendingLocationWaitingAuth = false
    private var pendingLocationTimeout: DispatchWorkItem?

    @objc func pickPhoto(_ call: CAPPluginCall) {
        guard photoCall == nil, filesCall == nil else {
            call.reject("Another picker is active", "UNAVAILABLE")
            return
        }
        photoCall = call
        if call.getString("source", "photos") == "camera" {
            requestCameraAccess { [weak self] granted in
                guard granted else {
                    self?.photoCall = nil
                    call.reject("Camera permission was denied", "PERMISSION_DENIED")
                    return
                }
                self?.presentCamera(call)
            }
        } else {
            requestPhotoAccess { [weak self] granted in
                guard granted else {
                    self?.photoCall = nil
                    call.reject("Photo library permission was denied", "PERMISSION_DENIED")
                    return
                }
                self?.presentPhotoLibrary(call)
            }
        }
    }

    private func requestCameraAccess(completion: @escaping (Bool) -> Void) {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            completion(true)
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { granted in
                DispatchQueue.main.async { completion(granted) }
            }
        case .denied, .restricted:
            completion(false)
        @unknown default:
            completion(false)
        }
    }

    private func requestPhotoAccess(completion: @escaping (Bool) -> Void) {
        switch PHPhotoLibrary.authorizationStatus(for: .readWrite) {
        case .authorized, .limited:
            completion(true)
        case .notDetermined:
            PHPhotoLibrary.requestAuthorization(for: .readWrite) { status in
                DispatchQueue.main.async { completion(status == .authorized || status == .limited) }
            }
        case .denied, .restricted:
            completion(false)
        @unknown default:
            completion(false)
        }
    }

    // Capacitor invokes plugin methods on a background queue, and the
    // already-authorized permission paths call back synchronously: every
    // UIKit presentation must hop to the main thread itself.
    private func presentCamera(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self, let viewController = self.bridge?.viewController else {
                self?.photoCall = nil
                call.reject("The camera is unavailable", "UNAVAILABLE")
                return
            }
            guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
                self.photoCall = nil
                call.reject("The camera is unavailable", "UNAVAILABLE")
                return
            }
            let picker = UIImagePickerController()
            picker.sourceType = .camera
            picker.delegate = self
            picker.modalPresentationStyle = .fullScreen
            viewController.present(picker, animated: true)
        }
    }

    private func presentPhotoLibrary(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self, let viewController = self.bridge?.viewController else {
                self?.photoCall = nil
                call.reject("The photo library is unavailable", "UNAVAILABLE")
                return
            }
            let picker = UIImagePickerController()
            picker.sourceType = .photoLibrary
            picker.delegate = self
            // iPad presents the photo picker as a popover and crashes without an anchor.
            if UIDevice.current.userInterfaceIdiom == .pad {
                picker.modalPresentationStyle = .popover
                if let popover = picker.popoverPresentationController, let view = viewController.view {
                    popover.sourceView = view
                    popover.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.maxY - 1, width: 1, height: 1)
                    popover.permittedArrowDirections = []
                }
            }
            viewController.present(picker, animated: true)
        }
    }

    @objc func pickFiles(_ call: CAPPluginCall) {
        guard photoCall == nil, filesCall == nil else {
            call.reject("Another picker is active", "UNAVAILABLE")
            return
        }
        filesCall = call
        let allowMultiple = call.getBool("allowMultiple", true)
        DispatchQueue.main.async { [weak self] in
            guard let self, let viewController = self.bridge?.viewController else {
                self?.filesCall = nil
                call.reject("The file picker is unavailable", "UNAVAILABLE")
                return
            }
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [UTType.data])
            picker.allowsMultipleSelection = allowMultiple
            picker.delegate = self
            viewController.present(picker, animated: true)
        }
    }

    public func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
        picker.dismiss(animated: true)
        photoCall?.resolve()
        photoCall = nil
    }

    public func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
        picker.dismiss(animated: true)
        guard let call = photoCall else { return }
        photoCall = nil
        do {
            var url = info[.imageURL] as? URL
            var temporary = false
            if picker.sourceType == .camera || url == nil {
                guard let image = info[.originalImage] as? UIImage,
                      let data = image.jpegData(compressionQuality: 0.9) else {
                    call.reject("Unable to read the selected photo", "NATIVE_FAILED")
                    return
                }
                let target = FileManager.default.temporaryDirectory.appendingPathComponent("camera-\(UUID().uuidString).jpg")
                try data.write(to: target, options: .atomic)
                pickedFilesLock.lock()
                temporaryCameraFiles[target.absoluteString] = target
                pickedFilesLock.unlock()
                temporary = true
                url = target
            }
            guard let selected = url else {
                call.resolve()
                return
            }
            if !temporary {
                pickedFilesLock.lock()
                pickedFileUrls.insert(selected.absoluteString)
                pickedFilesLock.unlock()
            }
            call.resolve(["file": try descriptor(for: selected, temporary: temporary)])
        } catch {
            call.reject("Unable to read the selected photo", "NATIVE_FAILED", error)
        }
    }

    public func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        filesCall?.resolve()
        filesCall = nil
    }

    public func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let call = filesCall else { return }
        filesCall = nil
        do {
            pickedFilesLock.lock()
            pickedFileUrls.formUnion(urls.map { $0.absoluteString })
            pickedFilesLock.unlock()
            let files = try urls.map { try descriptor(for: $0, temporary: false) }
            call.resolve(["files": files])
        } catch {
            call.reject("Unable to read the selected files", "NATIVE_FAILED", error)
        }
    }

    @objc func readFile(_ call: CAPPluginCall) {
        guard let raw = call.getString("uri"), let url = URL(string: raw) else {
            call.reject("A file URI is required", "NATIVE_FAILED")
            return
        }
        if let requestedLength = call.getInt("length") {
            readFileChunk(call, url: url, requestedLength: requestedLength)
            return
        }
        let temporary = call.getBool("temporary", false)
        defer { if temporary { deleteTemporaryCameraFile(raw) } }
        do {
            if url.isFileURL && !isReadablePickedFile(url) {
                call.reject("Only files picked in this session can be read by path", "NATIVE_FAILED")
                return
            }
            let accessing = url.startAccessingSecurityScopedResource()
            defer { if accessing { url.stopAccessingSecurityScopedResource() } }
            let values = try url.resourceValues(forKeys: [.fileSizeKey, .nameKey])
            if let size = values.fileSize, size > maxFileBytes {
                call.reject("File exceeds the 25 MB limit", "TOO_LARGE")
                return
            }
            let data = try Data(contentsOf: url, options: .mappedIfSafe)
            if data.count > maxFileBytes {
                call.reject("File exceeds the 25 MB limit", "TOO_LARGE")
                return
            }
            call.resolve([
                "name": values.name ?? url.lastPathComponent,
                "mime": mimeType(for: url),
                "size": data.count,
                "data": data.base64EncodedString(),
            ])
        } catch {
            call.reject("Unable to read the selected file", "NATIVE_FAILED", error)
        }
    }

    private func readFileChunk(_ call: CAPPluginCall, url: URL, requestedLength: Int) {
        let offset = max(0, call.getInt("offset") ?? 0)
        let temporary = call.getBool("temporary", false)
        DispatchQueue.global(qos: .userInitiated).async {
            var end = false
            defer { if temporary && end { self.deleteTemporaryCameraFile(url.absoluteString) } }
            do {
                if url.isFileURL && !self.isReadablePickedFile(url) {
                    call.reject("Only files picked in this session can be read by path", "NATIVE_FAILED")
                    return
                }
                if requestedLength <= 0 || offset > self.maxFileBytes {
                    call.reject("Invalid file chunk request", "NATIVE_FAILED")
                    return
                }
                let accessing = url.startAccessingSecurityScopedResource()
                defer { if accessing { url.stopAccessingSecurityScopedResource() } }
                let values = try url.resourceValues(forKeys: [.fileSizeKey, .nameKey])
                if let size = values.fileSize, size > self.maxFileBytes {
                    call.reject("File exceeds the 25 MB limit", "TOO_LARGE")
                    return
                }
                let length = min(requestedLength, 256 * 1024)
                let handle = try FileHandle(forReadingFrom: url)
                defer { try? handle.close() }
                try handle.seek(toOffset: UInt64(offset))
                let data = try handle.read(upToCount: length) ?? Data()
                if offset + data.count > self.maxFileBytes {
                    call.reject("File exceeds the 25 MB limit", "TOO_LARGE")
                    return
                }
                end = data.count < length || (values.fileSize.map { offset + data.count >= $0 } ?? false)
                call.resolve([
                    "name": values.name ?? url.lastPathComponent,
                    "mime": self.mimeType(for: url),
                    "size": values.fileSize ?? -1,
                    "offset": offset,
                    "chunked": true,
                    "end": end,
                    "data": data.base64EncodedString(),
                ])
            } catch {
                call.reject("Unable to read the selected file", "NATIVE_FAILED", error)
            }
        }
    }

    @objc func shareArtifact(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"),
              let url = URL(string: raw),
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = components.scheme?.lowercased(),
              (scheme == "https" || scheme == "http"),
              components.host != nil,
              components.user == nil,
              components.password == nil else {
            call.reject("Only HTTP(S) artifact URLs can be shared", "NATIVE_FAILED")
            return
        }
        let filename = call.getString("filename", "File")
        // The activity view is UIKit: it must be built and presented on the
        // main thread, not on Capacitor's background plugin queue.
        DispatchQueue.main.async { [weak self] in
            guard let self, let viewController = self.bridge?.viewController else {
                call.reject("System sharing is unavailable", "UNAVAILABLE")
                return
            }
            let activity = UIActivityViewController(activityItems: [url], applicationActivities: nil)
            activity.setValue(filename, forKey: "subject")
            if let popover = activity.popoverPresentationController, let view = viewController.view {
                popover.sourceView = view
                popover.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.maxY - 1, width: 1, height: 1)
            }
            activity.completionWithItemsHandler = { _, completed, _, error in
                if let error {
                    call.reject("System sharing failed", "NATIVE_FAILED", error)
                } else {
                    call.resolve(["result": completed ? "shared" : "cancelled"])
                }
            }
            viewController.present(activity, animated: true)
        }
    }

    // MARK: saveMedia

    private let maxMediaBytes = 250 * 1024 * 1024

    /// Same-origin signed `/files/` URL validation — the shell mirror of the
    /// bootstrap check, so a compromised or buggy web layer cannot turn the
    /// plugin into an open downloader.
    private func validatedMediaURL(_ call: CAPPluginCall) -> (url: URL, kind: String, filename: String, mime: String)? {
        guard let raw = call.getString("url"),
              let url = URL(string: raw),
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.scheme?.lowercased() == "https",
              let host = components.host?.lowercased(),
              let remoteHost = URLComponents(string: NativeShellConfiguration.load()?.remoteOrigin ?? "")?.host?.lowercased(),
              host == remoteHost,
              components.path.hasPrefix("/files/"),
              components.user == nil,
              components.password == nil else {
            call.reject("Only same-origin signed media URLs can be saved", "NATIVE_FAILED")
            return nil
        }
        guard let kind = call.getString("kind"), kind == "image" || kind == "video" || kind == "audio" else {
            call.reject("Only image, video and audio media can be saved", "NATIVE_FAILED")
            return nil
        }
        let filename = call.getString("filename", "media")
        let mime = call.getString("mime", "")
        return (url, kind, filename, mime)
    }

    @objc func saveMedia(_ call: CAPPluginCall) {
        guard let input = validatedMediaURL(call) else { return }
        let needsPhotos = input.kind == "image" || input.kind == "video"
        let begin = { [weak self] in
            self?.downloadMedia(call, input: input)
        }
        if needsPhotos {
            // Permission is checked and requested BEFORE any byte is downloaded.
            switch PHPhotoLibrary.authorizationStatus(for: .addOnly) {
            case .authorized, .limited:
                begin()
            case .notDetermined:
                PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
                    DispatchQueue.main.async {
                        if status == .authorized || status == .limited {
                            begin()
                        } else {
                            call.reject("Photo library permission was denied", "PERMISSION_DENIED")
                        }
                    }
                }
            case .denied, .restricted:
                call.reject("Photo library permission was denied", "PERMISSION_DENIED")
            @unknown default:
                call.reject("Photo library permission was denied", "PERMISSION_DENIED")
            }
        } else {
            begin()
        }
    }

    private func downloadMedia(_ call: CAPPluginCall, input: (url: URL, kind: String, filename: String, mime: String)) {
        // The signed route requires the WebView session cookie; copy the
        // matching cookies into a one-shot ephemeral session (no cache, no
        // shared cookie jar).
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            guard let webView = self.bridge?.webView else {
                call.reject("The web view is unavailable", "UNAVAILABLE")
                return
            }
            webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { cookies in
                let matching = cookies.filter { cookie in
                    if let expires = cookie.expiresDate, expires < Date() { return false }
                    let cookieDomain = cookie.domain.lowercased()
                    let host = (input.url.host ?? "").lowercased()
                    let domainMatch = cookieDomain.hasPrefix(".")
                        ? (host.hasSuffix(cookieDomain) || host == String(cookieDomain.dropFirst()))
                        : host == cookieDomain
                    if !domainMatch { return false }
                    return input.url.path.hasPrefix(cookie.path)
                }
                var request = URLRequest(url: input.url, timeoutInterval: 60)
                if !matching.isEmpty {
                    let headers = HTTPCookie.requestHeaderFields(with: matching)
                    for (field, value) in headers {
                        request.setValue(value, forHTTPHeaderField: field)
                    }
                }
                let configuration = URLSessionConfiguration.ephemeral
                configuration.timeoutIntervalForRequest = 60
                configuration.timeoutIntervalForResource = 600
                configuration.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
                let session = URLSession(configuration: configuration)
                let task = session.downloadTask(with: request) { [weak self] location, response, error in
                    session.invalidateAndCancel()
                    self?.handleMediaDownload(call, input: input, location: location, response: response, error: error)
                }
                task.resume()
            }
        }
    }

    private func handleMediaDownload(_ call: CAPPluginCall, input: (url: URL, kind: String, filename: String, mime: String), location: URL?, response: URLResponse?, error: Error?) {
        guard error == nil, let location, let http = response as? HTTPURLResponse else {
            call.reject("Media download failed", "NATIVE_FAILED", error)
            return
        }
        guard http.statusCode == 200 else {
            call.reject("Media download returned HTTP \(http.statusCode)", "NATIVE_FAILED")
            return
        }
        if http.expectedContentLength > 0, http.expectedContentLength > Int64(maxMediaBytes) {
            call.reject("Media exceeds the 250 MB limit", "TOO_LARGE")
            return
        }
        do {
            let attributes = try FileManager.default.attributesOfItem(atPath: location.path)
            let size = (attributes[.size] as? NSNumber)?.int64Value ?? 0
            if size > Int64(maxMediaBytes) {
                call.reject("Media exceeds the 250 MB limit", "TOO_LARGE")
                return
            }
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent("idbots-media-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let target = directory.appendingPathComponent(sanitizedMediaFilename(input.filename, mime: input.mime))
            try FileManager.default.moveItem(at: location, to: target)
            finishMediaSave(call, input: input, file: target, directory: directory)
        } catch {
            call.reject("Media download failed", "NATIVE_FAILED", error)
        }
    }

    private func finishMediaSave(_ call: CAPPluginCall, input: (url: URL, kind: String, filename: String, mime: String), file: URL, directory: URL) {
        let cleanup: () -> Void = { _ = try? FileManager.default.removeItem(at: directory) }
        if input.kind == "audio" {
            shareMediaFile(call, file: file, cleanup: cleanup)
            return
        }
        let mediaType: PHAssetResourceType = input.kind == "video" ? .video : .photo
        PHPhotoLibrary.shared().performChanges {
            let request = PHAssetCreationRequest.forAsset()
            let options = PHAssetResourceCreationOptions()
            request.addResource(with: mediaType, fileURL: file, options: options)
        } completionHandler: { [weak self] success, error in
            if success {
                cleanup()
                call.resolve(["result": "saved"])
                return
            }
            // Photos can refuse formats it cannot import (e.g. webm): fall
            // back to the share sheet with the same file instead of failing.
            self?.shareMediaFile(call, file: file, cleanup: cleanup)
        }
    }

    private func shareMediaFile(_ call: CAPPluginCall, file: URL, cleanup: @escaping () -> Void) {
        DispatchQueue.main.async { [weak self] in
            guard let self, let viewController = self.bridge?.viewController else {
                cleanup()
                call.reject("System sharing is unavailable", "UNAVAILABLE")
                return
            }
            let activity = UIActivityViewController(activityItems: [file], applicationActivities: nil)
            if let popover = activity.popoverPresentationController, let view = viewController.view {
                popover.sourceView = view
                popover.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.maxY - 1, width: 1, height: 1)
            }
            activity.completionWithItemsHandler = { _, completed, _, error in
                cleanup()
                if let error {
                    call.reject("System sharing failed", "NATIVE_FAILED", error)
                } else {
                    call.resolve(["result": completed ? "shared" : "cancelled"])
                }
            }
            viewController.present(activity, animated: true)
        }
    }

    /// Photos picks the asset type from the extension: strip path-hostile
    /// characters and force the extension consistent with the declared mime.
    private func sanitizedMediaFilename(_ raw: String, mime: String) -> String {
        var name = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty { name = "media" }
        name = String(name.unicodeScalars.map { scalar -> Character in
            if scalar == "/" || scalar == "\\" || scalar == ":" || CharacterSet.controlCharacters.contains(scalar) {
                return "-"
            }
            return Character(scalar)
        })
        name = String(name.prefix(120))
        if let mimeExtension = UTType(mimeType: mime)?.preferredFilenameExtension {
            let current = (name as NSString).pathExtension.lowercased()
            if current != mimeExtension.lowercased() {
                name = (name as NSString).deletingPathExtension + "." + mimeExtension
            }
        }
        return name
    }

    @objc func setSecureScreen(_ call: CAPPluginCall) {
        NativeSecureScreen.setEnabled(call.getBool("enabled", false))
        call.resolve()
    }

    @objc func haptic(_ call: CAPPluginCall) {
        let style = call.getString("style", "medium")
        DispatchQueue.main.async { [weak self] in
            switch style {
            case "prepare":
                let generator = UIImpactFeedbackGenerator(style: .heavy)
                generator.prepare()
                self?.readyImpactGenerator = generator
            case "ready", "heavy":
                let generator = self?.readyImpactGenerator ?? UIImpactFeedbackGenerator(style: .heavy)
                self?.readyImpactGenerator = nil
                generator.impactOccurred(intensity: 1.0)
            case "light":
                let generator = UIImpactFeedbackGenerator(style: .light)
                generator.impactOccurred()
            default:
                let generator = UIImpactFeedbackGenerator(style: .medium)
                generator.impactOccurred()
            }
            call.resolve()
        }
    }

    @objc func getLocationPermission(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self else {
                call.resolve(["status": "unavailable"])
                return
            }
            let manager = self.ensureLocationManager()
            call.resolve(["status": self.mapLocationPermission(manager.authorizationStatus)])
        }
    }

    @objc func getCurrentLocation(_ call: CAPPluginCall) {
        let precise = call.getBool("precise", false)
        let promptIfNeeded = call.getBool("promptIfNeeded", true)
        let rawTimeoutMs = call.getInt("timeoutMs", 15_000)
        let timeoutMs = max(3_000, min(30_000, rawTimeoutMs))

        DispatchQueue.main.async { [weak self] in
            guard let self else {
                call.reject("Native geolocation is unavailable", "UNAVAILABLE")
                return
            }
            let manager = self.ensureLocationManager()
            let status = manager.authorizationStatus
            switch status {
            case .denied, .restricted:
                call.reject("Location permission was denied", "PERMISSION_DENIED")
                return
            case .notDetermined:
                if !promptIfNeeded {
                    call.reject("Location permission has not been granted", "PERMISSION_DENIED")
                    return
                }
            case .authorizedWhenInUse, .authorizedAlways:
                if let cached = manager.location, self.isFreshCachedLocation(cached, precise: precise) {
                    call.resolve(self.formatLocationPayload(cached))
                    return
                }
            @unknown default:
                call.reject("Location permission status is unavailable", "UNAVAILABLE")
                return
            }

            let targetAccuracy = precise ? kCLLocationAccuracyNearestTenMeters : kCLLocationAccuracyHundredMeters
            if self.pendingLocationCalls.isEmpty || precise {
                manager.desiredAccuracy = targetAccuracy
            }
            self.pendingLocationCalls.append(call)

            if self.pendingLocationTimeout == nil {
                // Allow extra time when waiting for the owner to respond to the OS prompt.
                let effectiveTimeoutMs = status == .notDetermined ? max(timeoutMs, 20_000) : timeoutMs
                let work = DispatchWorkItem { [weak self] in
                    self?.finishPendingLocationsWithTimeout()
                }
                self.pendingLocationTimeout = work
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(effectiveTimeoutMs), execute: work)
            }

            if status == .notDetermined {
                if !self.pendingLocationWaitingAuth {
                    self.pendingLocationWaitingAuth = true
                    manager.requestWhenInUseAuthorization()
                }
            } else {
                manager.requestLocation()
            }
        }
    }

    @objc func openLocationSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let url = URL(string: UIApplication.openSettingsURLString),
                  UIApplication.shared.canOpenURL(url) else {
                call.reject("System location settings are unavailable", "UNAVAILABLE")
                return
            }
            UIApplication.shared.open(url, options: [:]) { opened in
                if opened {
                    call.resolve()
                } else {
                    call.reject("Unable to open system location settings", "UNAVAILABLE")
                }
            }
        }
    }

    public func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.pendingLocationWaitingAuth else { return }
            let status = manager.authorizationStatus
            switch status {
            case .authorizedWhenInUse, .authorizedAlways:
                self.pendingLocationWaitingAuth = false
                if !self.pendingLocationCalls.isEmpty {
                    manager.requestLocation()
                }
            case .denied, .restricted:
                self.pendingLocationWaitingAuth = false
                self.rejectPendingLocations("Location permission was denied", code: "PERMISSION_DENIED")
            case .notDetermined:
                break
            @unknown default:
                self.pendingLocationWaitingAuth = false
                self.rejectPendingLocations("Location permission is unavailable", code: "UNAVAILABLE")
            }
        }
    }

    public func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        DispatchQueue.main.async { [weak self] in
            guard let self, let location = locations.last else { return }
            guard location.horizontalAccuracy >= 0 else { return }
            self.resolvePendingLocations(self.formatLocationPayload(location))
        }
    }

    public func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if let clError = error as? CLError {
                if clError.code == .locationUnknown {
                    // Transient CoreLocation state; keep waiting until timeout.
                    return
                }
                if clError.code == .denied {
                    self.rejectPendingLocations("Location permission was denied", code: "PERMISSION_DENIED")
                    return
                }
            }
            self.rejectPendingLocations("Unable to determine device location", code: "UNAVAILABLE")
        }
    }

    private func ensureLocationManager() -> CLLocationManager {
        if let existing = locationManager {
            return existing
        }
        let manager = CLLocationManager()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
        locationManager = manager
        return manager
    }

    private func mapLocationPermission(_ status: CLAuthorizationStatus) -> String {
        switch status {
        case .authorizedWhenInUse, .authorizedAlways:
            return "granted"
        case .notDetermined:
            return "prompt"
        case .denied, .restricted:
            return "denied"
        @unknown default:
            return "unavailable"
        }
    }

    private func isFreshCachedLocation(_ location: CLLocation, precise: Bool) -> Bool {
        guard location.horizontalAccuracy >= 0 else { return false }
        let ageSeconds = abs(location.timestamp.timeIntervalSinceNow)
        if precise {
            return ageSeconds <= 15 && location.horizontalAccuracy <= 100
        }
        return ageSeconds <= 60 && location.horizontalAccuracy <= 1_000
    }

    private func formatLocationPayload(_ location: CLLocation) -> [String: Any] {
        var payload: [String: Any] = [
            "latitude": location.coordinate.latitude,
            "longitude": location.coordinate.longitude,
            "capturedAt": Int64(location.timestamp.timeIntervalSince1970 * 1000),
        ]
        if location.horizontalAccuracy >= 0 {
            payload["accuracyMeters"] = location.horizontalAccuracy
        }
        return payload
    }

    private func resolvePendingLocations(_ payload: [String: Any]) {
        pendingLocationTimeout?.cancel()
        pendingLocationTimeout = nil
        pendingLocationWaitingAuth = false
        let calls = pendingLocationCalls
        pendingLocationCalls.removeAll()
        for call in calls {
            call.resolve(payload)
        }
    }

    private func rejectPendingLocations(_ message: String, code: String) {
        pendingLocationTimeout?.cancel()
        pendingLocationTimeout = nil
        pendingLocationWaitingAuth = false
        let calls = pendingLocationCalls
        pendingLocationCalls.removeAll()
        for call in calls {
            call.reject(message, code)
        }
    }

    private func finishPendingLocationsWithTimeout() {
        pendingLocationTimeout = nil
        pendingLocationWaitingAuth = false
        if let cached = locationManager?.location,
           cached.horizontalAccuracy >= 0,
           abs(cached.timestamp.timeIntervalSinceNow) <= 900 {
            resolvePendingLocations(formatLocationPayload(cached))
            return
        }
        rejectPendingLocations("Timed out waiting for device location", code: "UNAVAILABLE")
    }

    private func descriptor(for url: URL, temporary: Bool) throws -> [String: Any] {
        let values = try url.resourceValues(forKeys: [.fileSizeKey, .nameKey])
        return [
            "uri": url.absoluteString,
            "name": values.name ?? url.lastPathComponent,
            "mime": mimeType(for: url),
            "size": values.fileSize ?? -1,
            "temporary": temporary,
        ]
    }

    private func mimeType(for url: URL) -> String {
        UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
    }

    private func isOwnedCameraFile(_ url: URL) -> Bool {
        let root = FileManager.default.temporaryDirectory.standardizedFileURL.path
        return url.standardizedFileURL.path.hasPrefix(root + "/") && url.lastPathComponent.hasPrefix("camera-")
    }

    /// Reads by path are limited to files the user handed us themselves: the
    /// camera temporaries we wrote, and the photo/document picker URLs.
    private func isReadablePickedFile(_ url: URL) -> Bool {
        if isOwnedCameraFile(url) { return true }
        pickedFilesLock.lock()
        defer { pickedFilesLock.unlock() }
        return pickedFileUrls.contains(url.absoluteString) || pickedFileUrls.contains(url.standardizedFileURL.absoluteString)
    }

    private func deleteTemporaryCameraFile(_ raw: String) {
        pickedFilesLock.lock()
        let url = temporaryCameraFiles.removeValue(forKey: raw)
        pickedFilesLock.unlock()
        guard let url, isOwnedCameraFile(url) else { return }
        try? FileManager.default.removeItem(at: url)
    }
}

enum NativeSecureScreen {
    private static var enabled = false
    private static var coverView: UIView?

    static func setEnabled(_ value: Bool) {
        enabled = value
        if !value {
            coverView?.removeFromSuperview()
            coverView = nil
        }
    }

    static func didEnterBackground(in window: UIWindow?) {
        guard enabled, let window, coverView == nil else { return }
        let cover = UIView(frame: window.bounds)
        cover.backgroundColor = .systemBackground
        cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        window.addSubview(cover)
        coverView = cover
    }

    static func willEnterForeground() {
        coverView?.removeFromSuperview()
        coverView = nil
    }
}
