//
//  ScannerView.swift
//  Ticket Check In
//

import SwiftUI
import AVFoundation
import AudioToolbox

struct ScannerView: View {
    let switchToManual: () -> Void

    @ObservedObject private var api = APIService.shared
    @ObservedObject private var bluetooth = BluetoothManager.shared
    @AppStorage("scannerPairToken")        private var scannerPairToken: String = ""
    @AppStorage("displayModeActive")       private var displayModeActive   = false
    @AppStorage("displayInitialMode")      private var displayInitialMode  = "bluetooth"
    @AppStorage("displayPreconnectURL")    private var displayPreconnectURL = ""
    @AppStorage("lastSelectedEventData")   private var lastSelectedEventData: Data = Data()
    @AppStorage("scannerMode")             private var scannerMode: String = "none"
    // No-login scan-link lock (see ScanLinkEntrySheet in EventsView.swift) —
    // when set, this scanner is pinned to exactly this event.
    @AppStorage("scanLinkEventData")       private var scanLinkEventData: Data = Data()
    @AppStorage("scanLinkJustEntered")     private var scanLinkJustEntered = false
    @State private var showScanLinkEnter = false
    @State private var showEventPicker = false
    // Set when the event this scanner is locked to (lastSelectedEventData)
    // turns out to be unreachable on the currently signed-in account — either
    // no one is signed in, or the account has no access to that event (e.g.
    // it switched accounts, or access was revoked). Blocks scanning until
    // resolved via Switch Account or Switch Event.
    @State private var eventAccessIssue: EventAccessIssue?
    // How long the full-screen scan result stays up — a per-device
    // preference, set from Settings > Scanner.
    @AppStorage("resultDisplayDuration")   private var resultDisplayDuration: Double = 1.2

    // Full-screen overlay state (reentry exit confirm only)
    @State private var scanResult: ScanResult?
    // History strip at bottom
    @State private var recentScans: [ScanResult] = []
    @State private var isScanning = true
    @State private var lastRegistrationId: String?
    @State private var showingDetail = false
    @State private var selectedScan: ScanResult?
    @State private var lastScannedToken: String?
    @State private var lastScanTime: Date?
    @State private var pendingCheckoutToken: String?
    // A scan that has been read off the camera and sent, but whose answer
    // hasn't come back yet. Until this existed, the moment between reading a
    // QR code and the server replying showed *nothing at all*: on a venue's
    // overloaded wifi that is several seconds of a door person holding a phone
    // at a ticket with no idea whether it took, which is exactly when they
    // re-present the code or wave the guest through.
    @State private var pendingScan: PendingScan?
    @State private var pendingSlowTask: Task<Void, Never>?
    @State private var flashResult: ScanResult?
    @State private var flashVisible = false
    @State private var flashTask: Task<Void, Never>?
    @State private var flashScale: CGFloat = 1.0
    @State private var flashOpacity: Double = 1.0
    @State private var heartbeatTask: Task<Void, Never>?
    @State private var notifTask: Task<Void, Never>?
    @State private var exitOverlayAutoTask: Task<Void, Never>?
    @State private var notifBannerTitle = ""
    @State private var notifBannerMsg   = ""
    @State private var showNotifBanner  = false
    @State private var notifBannerIsChat = false
    @State private var notifDismissTask: Task<Void, Never>?
    @State private var showRoomChat = false
    @ObservedObject private var roomChat = RoomChatStore.shared
    @ObservedObject private var offline = OfflineBackupStore.shared
    private let scanDebounceInterval: TimeInterval = 5.0

    var body: some View {
        ZStack {
            CameraPreviewView(isScanning: $isScanning, onCode: handleCode)
                .ignoresSafeArea()
            viewfinderFrame
            bottomBar
            // Full-screen overlay only for reentry exit confirmation
            exitConfirmOverlay
            // "Got it — checking" while /api/validate is in flight
            if let pending = pendingScan {
                ScanPendingOverlay(isSlow: pending.isSlow)
                    .transition(.opacity)
                    .allowsHitTesting(false)
            }
            // 1-second fullscreen scan flash
            if flashVisible, let result = flashResult {
                ScanFlashOverlay(result: result)
                    .scaleEffect(flashScale)
                    .opacity(flashOpacity)
                    .transition(.opacity)
                    .allowsHitTesting(false)
            }
            // In-app notification banner (top of screen, works in Guided Access)
            if showNotifBanner {
                NotificationBanner(
                    title: notifBannerTitle,
                    message: notifBannerMsg,
                    onDismiss: dismissNotifBanner,
                    showsReply: notifBannerIsChat,
                    onSendReply: { reply in
                        let token = scannerPairToken
                        Task { await APIService.shared.sendScanMessage(pairToken: token, text: reply) }
                    }
                )
                .transition(.move(edge: .top).combined(with: .opacity))
                .zIndex(200)
            }
            // Room chat button (top-trailing) — every scanner + the monitor,
            // shown only once an organiser has turned it on for this event
            roomChatButton
            // Offline backup status (top-leading) — only when it's on for this
            // event or there are offline check-ins still waiting to sync
            offlineStatusButton
            // Persistent pill naming the locked event (scan-link mode only)
            scanLinkBanner
            // One-second full-screen "entering" animation, scan-link mode only
            scanLinkEnterOverlay
            // Blocks scanning if the locked event isn't reachable on this account
            if let issue = eventAccessIssue {
                EventAccessIssueOverlay(
                    issue: issue,
                    onSwitchEvent: { showEventPicker = true },
                    onSwitchAccount: switchAccount
                )
                .transition(.opacity)
                .zIndex(150)
            }
        }
        .animation(.spring(response: 0.4, dampingFraction: 0.8), value: showNotifBanner)
        .task { await verifyEventAccess() }
        .onAppear {
            UIApplication.shared.isIdleTimerDisabled = true
            startHeartbeat()
            startNotifListener()
            if scanLinkJustEntered, scanLinkEvent != nil {
                scanLinkJustEntered = false
                showEnteringAnimation()
            }
        }
        // A scan link opened from outside the app while this tab is already
        // on screen — onAppear above won't fire again for it.
        .onChange(of: scanLinkJustEntered) { entered in
            guard entered, scanLinkEvent != nil else { return }
            scanLinkJustEntered = false
            showEnteringAnimation()
        }
        .onDisappear {
            UIApplication.shared.isIdleTimerDisabled = false
            heartbeatTask?.cancel()
            notifTask?.cancel()
        }
        // The stream and heartbeat both capture the event they were started
        // for, so a switch left them reporting (and taking dashboard settings
        // from) the previous event until the tab was reopened.
        .onChange(of: selectedEventId()) { _ in
            startNotifListener()
            startHeartbeat()
        }
        .onChange(of: offline.syncReport) { report in
            guard let report else { return }
            showNotifBannerWith(title: "Offline check-ins synced", message: report)
            offline.syncReport = nil
        }
        .onChange(of: bluetooth.receivedResult) { result in
            if let result = result {
                if result.status == "checkout_cmd" {
                    handleConfirmCheckout(registrationId: result.registrationId)
                    bluetooth.receivedResult = nil
                } else if result.status == "checkin_cmd" {
                    handleCheckInCommand(registrationId: result.registrationId)
                    bluetooth.receivedResult = nil
                }
            }
        }
        .sheet(isPresented: $showingDetail) {
            if let result = selectedScan ?? recentScans.first {
                TicketDetailSheet(result: result)
            }
        }
        .sheet(isPresented: $showEventPicker) {
            EventPickerSheet(
                onSelectEvent: { event in switchToOwnEvent(event) },
                onScanLink: { info in applyScanLink(info) }
            )
        }
        .sheet(isPresented: $showRoomChat) {
            RoomChatView(pairToken: scannerPairToken, eventName: currentEventInfo?.name ?? "")
        }
    }

    private var roomChatEnabledForCurrentEvent: Bool {
        (scanLinkEvent?.roomChatEnabled ?? selectedOwnEvent?.roomChatEnabled) ?? false
    }

    @ViewBuilder private var roomChatButton: some View {
        if roomChatEnabledForCurrentEvent {
            VStack {
                HStack {
                    Spacer()
                    Button {
                        showRoomChat = true
                        roomChat.unreadCount = 0
                    } label: {
                        ZStack(alignment: .topTrailing) {
                            Image(systemName: "bubble.left.and.bubble.right.fill")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(.white)
                                .padding(10)
                                .background(Color.black.opacity(0.55))
                                .clipShape(Circle())
                            if roomChat.unreadCount > 0 {
                                Text(roomChat.unreadCount > 9 ? "9+" : "\(roomChat.unreadCount)")
                                    .font(.system(size: 9, weight: .bold))
                                    .foregroundStyle(.white)
                                    .padding(4)
                                    .frame(minWidth: 16, minHeight: 16)
                                    .background(Color(red: 0.77, green: 0.16, blue: 0.29))
                                    .clipShape(Circle())
                                    .offset(x: 5, y: -5)
                            }
                        }
                    }
                    .padding(.trailing, 14)
                    .padding(.top, 8)
                }
                Spacer()
            }
            // Must beat scanLinkBanner's .zIndex(150) below — SwiftUI's
            // ZStack layers by explicit zIndex first, ZStack source order
            // only as the tiebreak, so this button sat behind the pill
            // (unclickable wherever they overlapped) despite coming later
            // in the ZStack until this was raised above it.
            .zIndex(160)
        }
    }

    private var offlineBackupEnabledForCurrentEvent: Bool {
        (scanLinkEvent?.offlineBackupEnabled ?? selectedOwnEvent?.offlineBackupEnabled) ?? false
    }

    private var offlineFallbackSeconds: Double {
        let ms = scanLinkEvent?.offlineFallbackMs ?? selectedOwnEvent?.offlineFallbackMs ?? 4000
        return Double(max(ms, 1000)) / 1000.0
    }

    /// Ready to answer from the local copy if the server doesn't.
    private var offlineReady: Bool {
        offlineBackupEnabledForCurrentEvent && offline.isReady(for: selectedEventId())
    }

    private func refreshOfflineCopy() async {
        await offline.refresh(eventId: selectedEventId(), enabled: offlineBackupEnabledForCurrentEvent, scanLinkToken: scanLinkEvent?.token)
    }

    @ViewBuilder private var offlineStatusButton: some View {
        if offlineBackupEnabledForCurrentEvent || !offline.queue.isEmpty {
            let pending = offline.queue.count
            let tint: Color = pending > 0 ? Color(red: 0.99, green: 0.83, blue: 0.30)
                : offlineReady ? Color(red: 0.53, green: 0.94, blue: 0.67)
                : .white.opacity(0.5)
            VStack {
                HStack {
                    Button {
                        showNotifBannerWith(title: "Offline backup", message: offline.statusText(
                            eventId: selectedEventId(), enabled: offlineBackupEnabledForCurrentEvent,
                            fallbackMs: scanLinkEvent?.offlineFallbackMs ?? selectedOwnEvent?.offlineFallbackMs))
                        Task { await offline.flush() }
                    } label: {
                        ZStack(alignment: .topTrailing) {
                            Image(systemName: "externaldrive.fill")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(tint)
                                .padding(10)
                                .background(Color.black.opacity(0.55))
                                .clipShape(Circle())
                            if pending > 0 {
                                Text(pending > 99 ? "99+" : "\(pending)")
                                    .font(.system(size: 9, weight: .bold))
                                    .foregroundStyle(.black)
                                    .padding(4)
                                    .frame(minWidth: 16, minHeight: 16)
                                    .background(tint)
                                    .clipShape(Capsule())
                                    .offset(x: 5, y: -5)
                            }
                        }
                    }
                    .accessibilityLabel("Offline backup status")
                    .padding(.leading, 14)
                    .padding(.top, 8)
                    Spacer()
                }
                Spacer()
            }
            // Same reasoning as roomChatButton's zIndex.
            .zIndex(160)
        }
    }

    @ViewBuilder private var viewfinderFrame: some View {
        VStack {
            Spacer()
            RoundedRectangle(cornerRadius: 12)
                .strokeBorder(Color.white.opacity(0.7), lineWidth: 3)
                .frame(width: 260, height: 260)
            Spacer()
            Spacer()
        }
    }

    // Full-screen confirm overlay — reentry exit only
    @ViewBuilder private var exitConfirmOverlay: some View {
        if let result = scanResult, result.status == .reentryExitPrompt {
            ScanResultOverlay(
                result: result,
                onConfirmCheckout: { handleConfirmCheckout() },
                onCancel: dismissExitOverlay
            )
            .transition(.opacity)
            .animation(.easeInOut(duration: 0.2), value: scanResult != nil)
        }
    }

    @ViewBuilder private var bottomBar: some View {
        VStack(spacing: 0) {
            Spacer()
            VStack(spacing: 10) {
                // The last scan gets its full info shown directly (no tap
                // needed) — name/email/event on one side, custom fields on
                // the other if any exist. Older scans stay as compact cards
                // you can tap into for the same detail.
                if let last = recentScans.first {
                    lastScanPanel(last)
                }
                if recentScans.count > 1 {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 10) {
                            ForEach(Array(recentScans.dropFirst().enumerated()), id: \.offset) { _, scan in
                                scanHistoryCard(scan)
                            }
                        }
                        .padding(.horizontal, 2)
                    }
                }
            }
            .padding(.horizontal, 20)
            .padding(.bottom, 40)
        }
    }

    @ViewBuilder
    private func lastScanPanel(_ scan: ScanResult) -> some View {
        let isGreen = scan.status == .success || scan.status == .reentryEnter
        let isBlue  = scan.status == .checkedOut
        let accent: Color = isGreen ? .green : isBlue ? Color(red: 0.15, green: 0.39, blue: 0.92) : Color(red: 0.9, green: 0.5, blue: 0.1)
        let fields = (scan.customFields ?? [:]).filter { !$0.value.isEmpty }
        let fieldLine = fields.sorted(by: { $0.key < $1.key })
            .map { "\($0.key): \($0.value)" }
            .joined(separator: " · ")

        // Single stacked column, same shape as a check-in with no custom
        // fields. No event name — status title, name, email, then the
        // custom field (if any) as its own line.
        Button(action: { selectedScan = scan; showingDetail = true }) {
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 6) {
                    Image(systemName: isGreen ? "checkmark.circle.fill" : isBlue ? "arrow.uturn.left.circle.fill" : "exclamationmark.circle.fill")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(accent)
                    Text(scan.title)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(accent)
                }
                Text(scan.firstName ?? scan.name)
                    .font(.system(size: 19, weight: .bold))
                    .foregroundStyle(.white)
                    .lineLimit(1)
                if let email = scan.email, !email.isEmpty {
                    Text(email)
                        .font(.system(size: 13))
                        .foregroundStyle(.white.opacity(0.65))
                        .lineLimit(1)
                }
                if !fieldLine.isEmpty {
                    Text(fieldLine)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(.white.opacity(0.85))
                        .lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 16))
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func scanHistoryCard(_ scan: ScanResult) -> some View {
        let isGreen = scan.status == .success || scan.status == .reentryEnter
        let isBlue  = scan.status == .checkedOut
        let accent: Color = isGreen ? .green : isBlue ? Color(red: 0.15, green: 0.39, blue: 0.92) : Color(red: 0.9, green: 0.5, blue: 0.1)
        let fieldLine = (scan.customFields ?? [:]).filter { !$0.value.isEmpty }
            .sorted(by: { $0.key < $1.key })
            .map { "\($0.key): \($0.value)" }
            .joined(separator: " · ")

        // Older scans in the strip: just the name, plus the custom field
        // if there is one — no "Checked In!"/"Checked Back In!" status text.
        Button(action: { selectedScan = scan; showingDetail = true }) {
            HStack(spacing: 10) {
                Image(systemName: isGreen ? "checkmark.circle.fill" : isBlue ? "arrow.uturn.left.circle.fill" : "exclamationmark.circle.fill")
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(accent)
                VStack(alignment: .leading, spacing: 2) {
                    Text(scan.firstName ?? scan.name)
                        .font(.system(size: 15, weight: .bold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                    if !fieldLine.isEmpty {
                        Text(fieldLine)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(.white.opacity(0.6))
                            .lineLimit(1)
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .frame(minWidth: 170, maxWidth: 230, alignment: .leading)
            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 14))
        }
    }

    private func handleCode(_ token: String) {
        // Display QR code — launch display mode directly
        if token.contains("/display.html"), token.contains("token="), URL(string: token) != nil {
            displayPreconnectURL = token
            displayInitialMode   = "wifi"
            displayModeActive    = true
            return
        }

        // Don't interrupt a pending checkout confirmation
        if scanResult != nil { return }

        // 5-second same-token debounce — prevents accidental double-scan
        let now = Date()
        if let lastToken = lastScannedToken, let lastTime = lastScanTime,
           token == lastToken, now.timeIntervalSince(lastTime) < scanDebounceInterval {
            return
        }
        lastScannedToken = token
        lastScanTime = now
        // Camera keeps running — no isScanning = false

        // Scan-link QR — grant access to that event immediately, whether this
        // device is signed into its own account or not, and even if the
        // previously-selected own-account event is currently unreachable
        // (eventAccessIssue is showing). Scanning a link is the way out of
        // that state, so it must be checked before the bail-out below, not
        // after — otherwise the overlay blocks the one scan that fixes it.
        if let scanToken = extractScanLinkToken(from: token) {
            Task {
                do {
                    let info = try await APIService.shared.resolveScannerLink(token: scanToken)
                    await MainActor.run { applyScanLink(info) }
                } catch {
                    await MainActor.run {
                        showBanner(ScanResult(status: .error, title: "Invalid Scan Link", name: friendlyScanError(error)))
                        CheckInFeedback.shared.error()
                    }
                }
            }
            return
        }

        // Locked event isn't reachable on this account — resolve that first
        if eventAccessIssue != nil { return }

        beginPending(for: token)

        // With offline backup on, the server still gets the first chance —
        // but only for the event's fallback delay. After that (or the moment
        // the request fails outright) the answer comes from the local copy.
        // The request is left running rather than cancelled: if it did reach
        // the server, its late reply tells the offline queue the check-in
        // already landed, so the sync doesn't report it as a double entry.
        let backup = offlineReady
        let race = ScanRace()
        let answerFromCopy = {
            guard !race.answered else { return }
            race.answered = true
            race.fallback?.cancel()
            endPending(for: token)
            let (response, note) = offline.answer(token: token, eventName: currentEventInfo?.name, scanLinkToken: scanLinkEvent?.token)
            showResult(for: response, token: token, offlineNote: note)
        }
        if backup {
            let delay = offlineFallbackSeconds
            race.fallback = Task { @MainActor in
                try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
                guard !Task.isCancelled else { return }
                answerFromCopy()
            }
        }

        Task {
            do {
                if scannerPairToken.isEmpty { scannerPairToken = UUID().uuidString }
                let response = try await APIService.shared.validateTicket(token: token, pairToken: scannerPairToken, eventId: selectedEventId(), scanLinkToken: scanLinkEvent?.token)
                await MainActor.run {
                    if race.answered {
                        offline.noteLateReply(token: token, status: response.status)
                        return
                    }
                    race.answered = true
                    race.fallback?.cancel()
                    endPending(for: token)
                    offline.noteOnlineResult(token: token, response: response)
                    showResult(for: response, token: token)
                    if !offline.queue.isEmpty { Task { await offline.flush() } }
                }
            } catch {
                await MainActor.run {
                    // Only a connection problem or a server fault goes to the
                    // copy — a 401 (revoked link, signed out) must not be
                    // waved through by it.
                    if backup, Self.isConnectionFailure(error) {
                        answerFromCopy()
                        return
                    }
                    if race.answered { return }
                    race.answered = true
                    race.fallback?.cancel()
                    endPending(for: token)
                    // The scan is the one thing that definitely happened, so
                    // say which ticket failed rather than only that something
                    // did — a bare "The request timed out" gives a door person
                    // nothing to act on.
                    showBanner(ScanResult(status: .error, title: "Couldn't Check This Ticket", name: friendlyScanError(error)))
                    CheckInFeedback.shared.error()
                }
            }
        }
    }

    // MARK: - Pending scan
    //
    // Acknowledging the scan is separate from answering it. The code has been
    // read the instant this runs — that part never needs the network — so the
    // overlay goes up immediately and only the *verdict* waits. If the answer
    // is slow enough to worry about, the overlay says so rather than leaving
    // someone guessing whether the phone is working.

    /// How long the server gets before the overlay admits the connection is slow.
    private var slowScanThreshold: TimeInterval { 1.2 }

    private func beginPending(for token: String) {
        pendingSlowTask?.cancel()
        withAnimation(.easeOut(duration: 0.12)) { pendingScan = PendingScan(token: token) }
        // A light tap, distinct from the success/error patterns: it means
        // "read", not "checked in", and must never be mistaken for the latter.
        UIImpactFeedbackGenerator(style: .light).impactOccurred()

        pendingSlowTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: UInt64(slowScanThreshold * 1_000_000_000))
            guard !Task.isCancelled, pendingScan?.token == token else { return }
            withAnimation(.easeInOut(duration: 0.2)) { pendingScan?.isSlow = true }
        }
    }

    /// Only clears the overlay if it still belongs to this scan — two codes
    /// read in quick succession would otherwise have the first reply take down
    /// the second one's overlay and leave it waiting with no indicator at all.
    private func endPending(for token: String) {
        guard pendingScan?.token == token else { return }
        pendingSlowTask?.cancel()
        pendingSlowTask = nil
        pendingScan = nil
    }

    private static func isConnectionFailure(_ error: Error) -> Bool {
        if error is URLError { return true }
        if case APIError.httpError(let code) = error, code >= 500 { return true }
        return false
    }

    /// Network errors as something a person at a door can act on.
    private func friendlyScanError(_ error: Error) -> String {
        let urlError = error as? URLError
        switch urlError?.code {
        case .some(.timedOut):
            return "The connection timed out. Check the signal and scan again."
        case .some(.notConnectedToInternet), .some(.networkConnectionLost), .some(.cannotConnectToHost), .some(.cannotFindHost):
            return "No connection to the server. Check the signal and scan again."
        default:
            return error.localizedDescription
        }
    }

    private func showResult(for response: ValidateResponse, token: String, offlineNote: String? = nil) {
        var result: ScanResult
        let displayStatus: String
        switch response.status {
        case "valid":
            lastRegistrationId = response.registrationId ?? response.ticketId
            result = ScanResult(from: response, status: .success, title: "Checked In!")
            CheckInFeedback.shared.success()
            displayStatus = "valid"
        case "reentry_enter":
            lastRegistrationId = response.registrationId ?? response.ticketId
            result = ScanResult(from: response, status: .reentryEnter, title: "Checked Back In!")
            CheckInFeedback.shared.success()
            displayStatus = "reentry_enter"
        case "reentry_exit":
            pendingCheckoutToken = token
            result = ScanResult(from: response, status: .reentryExitPrompt, title: "Confirm Check-Out")
            CheckInFeedback.shared.checkout()
            withAnimation { scanResult = result }
            sendToDisplay(response: response, status: "reentry_exit")
            startExitOverlayAutoDismiss()
            return
        case "used":
            result = ScanResult(from: response, status: .alreadyUsed, title: "Already Checked In")
            CheckInFeedback.shared.alreadyUsed()
            displayStatus = "used"
        case "expired":
            result = ScanResult(from: response, status: .expired, title: "Ticket Expired")
            CheckInFeedback.shared.alreadyUsed()
            displayStatus = "expired"
        default:
            result = ScanResult(status: .error, title: "Invalid Ticket", name: response.name ?? "")
            CheckInFeedback.shared.error()
            displayStatus = "invalid"
        }
        result.offlineNote = offlineNote
        showBanner(result)
        sendToDisplay(response: response, status: displayStatus)
    }

    private static let maxRecentScans = 20

    private func showBanner(_ result: ScanResult) {
        recentScans.insert(result, at: 0)
        if recentScans.count > Self.maxRecentScans { recentScans.removeLast() }
        flashTask?.cancel()
        flashResult = result

        if flashVisible {
            flashScale = 0.95
            flashOpacity = 0.7
            withAnimation(.spring(response: 0.2, dampingFraction: 0.6)) {
                flashScale = 1.0
                flashOpacity = 1.0
            }
        } else {
            flashScale = 1.0
            flashOpacity = 1.0
            withAnimation(.easeInOut(duration: 0.15)) { flashVisible = true }
        }

        let durationNanos = UInt64(max(effectiveResultDuration, 0.3) * 1_000_000_000)
        flashTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: durationNanos)
            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: 0.25)) { flashVisible = false }
        }
    }

    private func handleConfirmCheckout(registrationId: String? = nil) {
        // Prefer the registrationId round-tripped from a display-initiated
        // command — it's stable even if this phone has scanned something
        // else since the exit prompt first appeared. Fall back to the local
        // pending token for a checkout confirmed directly on this phone.
        let rid = registrationId ?? lastRegistrationId
        let token = pendingCheckoutToken
        guard rid != nil || token != nil else { dismissExitOverlay(); return }
        exitOverlayAutoTask?.cancel()
        let captured = scanResult
        Task {
            do {
                if let rid {
                    try await APIService.shared.confirmCheckoutByRegistrationId(rid, pairToken: scannerPairToken, scanLinkToken: scanLinkEvent?.token)
                } else if let token {
                    try await APIService.shared.confirmCheckout(token: token, pairToken: scannerPairToken, scanLinkToken: scanLinkEvent?.token)
                }
                await MainActor.run {
                    offline.noteCheckout(token: token, registrationId: rid)
                    // No tone here — checkout() already played when the exit
                    // prompt appeared, matching the website, which is also
                    // silent on the actual /api/checkout confirm. Just a
                    // light tap so confirming still feels responsive.
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    let ble = BLEScanResult(
                        status: "checked_out",
                        name: captured?.name ?? "Guest",
                        firstName: captured?.firstName,
                        eventName: captured?.eventName,
                        registrationId: rid
                    )
                    BluetoothManager.shared.sendScanResult(ble)
                    let checkoutResult = ScanResult(
                        status: .checkedOut,
                        title: "Checked Out",
                        name: captured?.name ?? "Guest",
                        firstName: captured?.firstName,
                        eventName: captured?.eventName,
                        customFields: captured?.customFields
                    )
                    dismissExitOverlay()
                    showBanner(checkoutResult)
                }
            } catch {
                await MainActor.run { CheckInFeedback.shared.error() }
            }
        }
    }

    private func startExitOverlayAutoDismiss() {
        exitOverlayAutoTask?.cancel()
        exitOverlayAutoTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 30_000_000_000)
            guard !Task.isCancelled else { return }
            dismissExitOverlay()
        }
    }

    private func dismissExitOverlay() {
        exitOverlayAutoTask?.cancel()
        exitOverlayAutoTask = nil
        withAnimation { scanResult = nil }
        pendingCheckoutToken = nil
    }

    private func handleCheckInCommand(registrationId: String? = nil) {
        guard let rid = registrationId ?? lastRegistrationId else { return }
        Task {
            do {
                try await APIService.shared.checkIn(registrationId: rid)
                await MainActor.run {
                    CheckInFeedback.shared.success()
                    // Name/event are left blank — the display already knows
                    // them from the result it's confirming and fills them
                    // back in itself.
                    let ble = BLEScanResult(status: "checked_back_in", name: "", firstName: nil, eventName: nil, registrationId: rid)
                    BluetoothManager.shared.sendScanResult(ble)
                }
            } catch {
                await MainActor.run { CheckInFeedback.shared.error() }
            }
        }
    }

    private func sendToDisplay(response: ValidateResponse, status: String) {
        let ble = BLEScanResult(
            status: status,
            name: response.name ?? "Guest",
            firstName: response.firstName,
            eventName: response.eventName,
            registrationId: response.registrationId
        )
        BluetoothManager.shared.sendScanResult(ble)
    }

    private var scanLinkEvent: ScannerLinkInfo? {
        guard !scanLinkEventData.isEmpty else { return nil }
        return try? JSONDecoder().decode(ScannerLinkInfo.self, from: scanLinkEventData)
    }

    private var selectedOwnEvent: Event? {
        guard !lastSelectedEventData.isEmpty else { return nil }
        return try? JSONDecoder().decode(Event.self, from: lastSelectedEventData)
    }

    // Patches scanResultDurationMs into whichever event this scanner is
    // currently locked to and writes it straight back to the @AppStorage
    // blob it was decoded from — same effect as re-fetching the event, but
    // instant, driven by the settings_update SSE message from the dashboard's
    // scan-result-duration control instead of the 30s refresh poll.
    private func applyLiveScanResultDuration(_ ms: Int?) {
        if var link = scanLinkEvent {
            link.scanResultDurationMs = ms
            if let data = try? JSONEncoder().encode(link) { scanLinkEventData = data }
        } else if var event = selectedOwnEvent {
            event.scanResultDurationMs = ms
            if let data = try? JSONEncoder().encode(event) { lastSelectedEventData = data }
        }
    }

    // Same live-patch pattern as applyLiveScanResultDuration above, for the
    // room chat toggle (PUT /api/event/:id/room-chat).
    private func applyLiveRoomChatEnabled(_ enabled: Bool) {
        if var link = scanLinkEvent {
            link.roomChatEnabled = enabled
            if let data = try? JSONEncoder().encode(link) { scanLinkEventData = data }
        } else if var event = selectedOwnEvent {
            event.roomChatEnabled = enabled
            if let data = try? JSONEncoder().encode(event) { lastSelectedEventData = data }
        }
    }

    // Same live-patch pattern, for PUT /api/event/:id/offline-backup — and
    // fetches (or drops) the local copy straight away rather than on the next
    // heartbeat.
    private func applyLiveOfflineBackup(_ enabled: Bool, fallbackMs: Int?) {
        if var link = scanLinkEvent {
            link.offlineBackupEnabled = enabled
            if let fallbackMs { link.offlineFallbackMs = fallbackMs }
            if let data = try? JSONEncoder().encode(link) { scanLinkEventData = data }
        } else if var event = selectedOwnEvent {
            event.offlineBackupEnabled = enabled
            if let fallbackMs { event.offlineFallbackMs = fallbackMs }
            if let data = try? JSONEncoder().encode(event) { lastSelectedEventData = data }
        }
        Task { await refreshOfflineCopy() }
    }

    // Whatever event this scanner is currently locked to — a no-login scan
    // link (revocable via the banner's X) or the signed-in user's own choice
    // (only changed via the banner's Switch Event affordance).
    private var currentEventInfo: (name: String, color: String?, isLink: Bool)? {
        if let link = scanLinkEvent { return (link.eventName, link.color, true) }
        if let event = selectedOwnEvent { return (event.name, event.color, false) }
        return nil
    }

    private func selectedEventId() -> String? {
        if let scanLinkEvent { return scanLinkEvent.eventId }
        return selectedOwnEvent?.id
    }

    // An organiser's dashboard override (PUT /api/event/:id/scan-result-duration)
    // wins over this device's own Settings > Scanner preference, for every
    // scanner working the event — see scanResultDurationMs in db-sqlite.js.
    private var effectiveResultDuration: Double {
        let overrideMs = scanLinkEvent?.scanResultDurationMs ?? selectedOwnEvent?.scanResultDurationMs
        if let overrideMs { return Double(overrideMs) / 1000.0 }
        return resultDisplayDuration
    }

    // A scan-link lock never needs an account, so it's exempt from this
    // check entirely — only an own-account event selection can go stale
    // (signed out, or switched to an account without access to it).
    private func verifyEventAccess() async {
        guard scanLinkEvent == nil, let event = selectedOwnEvent else {
            eventAccessIssue = nil
            return
        }
        // A dropped connection says nothing about whether this account can
        // still reach the event. Treating it as "signed out" put a wall in
        // front of the door the moment the signal went — exactly when offline
        // backup needs the scanner to keep going.
        // Everything below awaits the network, and the operator can switch
        // events (or scan a link) in the meantime. Acting on the event this
        // check *started* with once it finishes wrote the old event straight
        // back over their new choice — tap X on a scan link, pick Dinner, and
        // the scanner silently went back to the previous event and called
        // every Dinner ticket "not valid for this event". So each result is
        // only applied if the selection is still the one that was checked.
        func stillSelected() -> Bool { scanLinkEvent == nil && selectedOwnEvent?.id == event.id }
        await api.checkAuth()
        guard stillSelected() else { return }
        guard api.isAuthenticated else {
            if await serverUnreachable() { return }
            guard stillSelected() else { return }
            eventAccessIssue = .notSignedIn(eventName: event.name)
            return
        }
        let events: [Event]
        do {
            events = try await api.getEvents()
        } catch is URLError {
            return
        } catch {
            events = []
        }
        guard stillSelected() else { return }
        guard let fresh = events.first(where: { $0.id == event.id }) else {
            eventAccessIssue = .noAccess(eventName: event.name)
            return
        }
        eventAccessIssue = nil
        // This already fetched the current event from the server — refresh
        // the cached copy everything else reads (selectedOwnEvent), not just
        // this one access check, or a dashboard change (like a scan result
        // duration override) would sit unused until lastSelectedEventData
        // got overwritten some other way, e.g. relaunching the app.
        if let encoded = try? JSONEncoder().encode(fresh) { lastSelectedEventData = encoded }
    }

    private func serverUnreachable() async -> Bool {
        do {
            _ = try await api.getCurrentUser()
            return false
        } catch is URLError {
            return true
        } catch {
            return false
        }
    }

    private func switchAccount() {
        Task {
            try? await api.logout()
            switchToManual()
        }
    }

    // Recognizes only an actual scan-link URL (/scan/TOKEN or ?scanToken=) —
    // never falls back to treating arbitrary scanned text as a token, so a
    // normal ticket QR is never misread as a scan link.
    private func extractScanLinkToken(from raw: String) -> String? {
        guard let url = URL(string: raw),
              let comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        if let qp = comps.queryItems?.first(where: { $0.name == "scanToken" })?.value, !qp.isEmpty { return qp }
        let segments = comps.path.split(separator: "/")
        if comps.path.contains("/scan/"), let last = segments.last { return String(last) }
        return nil
    }

    private func applyScanLink(_ info: ScannerLinkInfo) {
        scanLinkEventData = (try? JSONEncoder().encode(info)) ?? Data()
        // The link was just validated by the server, so any stale access
        // issue from a previous own-account event selection no longer
        // applies — clear it now rather than leaving that overlay (it
        // outranks the entering animation's z-index) on screen until the
        // next 30s heartbeat happens to call verifyEventAccess() again.
        eventAccessIssue = nil
        showEnteringAnimation()
        Task { await refreshOfflineCopy() }
    }

    private func switchToOwnEvent(_ event: Event) {
        scanLinkEventData = Data() // leaving link mode, if any
        lastSelectedEventData = (try? JSONEncoder().encode(event)) ?? Data()
        eventAccessIssue = nil // picked from this account's own event list — known-good
        showEnteringAnimation()
        Task { await refreshOfflineCopy() }
    }

    private func showEnteringAnimation() {
        showScanLinkEnter = true
        Task {
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            await MainActor.run { withAnimation(.easeInOut(duration: 0.35)) { showScanLinkEnter = false } }
        }
    }

    private func exitScanLinkMode() {
        // Used to force-navigate to Manual Check-In here when there was no
        // own-event fallback, since a bare scanner with nothing selected and
        // no pill was a dead end. scanLinkBanner now always renders a
        // "Select Event" pill in that case, so staying put and letting it
        // appear is enough — no redirect needed.
        scanLinkEventData = Data()
    }

    private func colorFromHex(_ hex: String?) -> Color? {
        guard var s = hex?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
        if s.hasPrefix("#") { s.removeFirst() }
        guard s.count == 6, let value = UInt32(s, radix: 16) else { return nil }
        return Color(
            red: Double((value >> 16) & 0xFF) / 255,
            green: Double((value >> 8) & 0xFF) / 255,
            blue: Double(value & 0xFF) / 255
        )
    }

    @ViewBuilder private var scanLinkEnterOverlay: some View {
        if showScanLinkEnter, let info = currentEventInfo {
            ZStack {
                Color(red: 0.043, green: 0.051, blue: 0.078).ignoresSafeArea()
                VStack(spacing: 14) {
                    ZStack {
                        Circle()
                            .fill(colorFromHex(info.color) ?? Color.accentColor)
                            .frame(width: 64, height: 64)
                        Image(systemName: "checkmark")
                            .font(.system(size: 26, weight: .bold))
                            .foregroundStyle(.white)
                    }
                    Text("ENTERING")
                        .font(.system(size: 13, weight: .bold))
                        .tracking(1.2)
                        .foregroundStyle(.white.opacity(0.5))
                    Text(info.name)
                        .font(.system(size: 24, weight: .heavy))
                        .foregroundStyle(.white)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 32)
                }
            }
            .transition(.opacity)
            .zIndex(300)
        }
    }

    // Persistent pill naming whichever event this scanner is locked to — a
    // scan link gets an X to exit; a signed-in user's own event gets a
    // switch affordance instead (full-screen picker, matching web). When
    // nothing is locked at all (fresh install, signed out of a stale
    // selection, or just tapped the X above with no own-event fallback),
    // this is the *only* way back in — Manual Check-In's empty state points
    // here, and the old event-browsing list doesn't exist anymore — so it
    // has to render unconditionally rather than only when there's already
    // something to show, or there'd be no way to ever pick a first event.
    @ViewBuilder private var scanLinkBanner: some View {
        if !showScanLinkEnter {
            VStack {
                Group {
                    if let info = currentEventInfo {
                        if info.isLink {
                            HStack(spacing: 8) {
                                Circle().fill(colorFromHex(info.color) ?? Color.accentColor).frame(width: 8, height: 8)
                                Text(info.name)
                                    .font(.system(size: 13, weight: .bold))
                                    .foregroundStyle(.white)
                                    .lineLimit(1)
                                Spacer(minLength: 0)
                                Button(action: exitScanLinkMode) {
                                    Image(systemName: "xmark")
                                        .font(.system(size: 11, weight: .bold))
                                        .foregroundStyle(.white.opacity(0.6))
                                }
                            }
                        } else {
                            Button(action: { showEventPicker = true }) {
                                HStack(spacing: 8) {
                                    Circle().fill(colorFromHex(info.color) ?? Color.accentColor).frame(width: 8, height: 8)
                                    Text(info.name)
                                        .font(.system(size: 13, weight: .bold))
                                        .foregroundStyle(.white)
                                        .lineLimit(1)
                                    Spacer(minLength: 0)
                                    Image(systemName: "arrow.triangle.2.circlepath")
                                        .font(.system(size: 11, weight: .bold))
                                        .foregroundStyle(.white.opacity(0.6))
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    } else {
                        Button(action: { showEventPicker = true }) {
                            HStack(spacing: 8) {
                                Image(systemName: "qrcode.viewfinder")
                                    .font(.system(size: 12, weight: .bold))
                                    .foregroundStyle(.white)
                                Text("Select Event")
                                    .font(.system(size: 13, weight: .bold))
                                    .foregroundStyle(.white)
                                Spacer(minLength: 0)
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 11, weight: .bold))
                                    .foregroundStyle(.white.opacity(0.6))
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(.ultraThinMaterial, in: Capsule())
                .padding(.leading, 16)
                // Reserve the corner the room-chat button sits in (see
                // roomChatButton's .padding(.trailing, 14) on a ~44pt
                // circle) so a long event name truncates against this edge
                // instead of growing underneath it — zIndex alone keeps the
                // button clickable either way, but a pill running right up
                // to/behind it still looked broken.
                .padding(.trailing, roomChatEnabledForCurrentEvent ? 60 : 16)
                .padding(.top, 8)
                Spacer()
            }
            .transition(.opacity)
            .zIndex(150)
        }
    }

    private func startHeartbeat() {
        heartbeatTask?.cancel()
        if scannerPairToken.isEmpty { scannerPairToken = UUID().uuidString }
        heartbeatTask = Task { @MainActor in
            while !Task.isCancelled {
                roomChat.reset(for: selectedEventId())
                await api.sendHeartbeat(pairToken: scannerPairToken, eventId: selectedEventId(), scanLinkToken: scanLinkEvent?.token)
                // Same cadence covers refreshing the selected event's own
                // data (see verifyEventAccess) — a scanner left open at the
                // door then picks up an organiser's dashboard change on its
                // own, not just when the tab is reopened or the app relaunched.
                await verifyEventAccess()
                // Offline backup: send anything queued, then pull a fresh copy
                // so check-ins made on other devices show up in it too.
                await refreshOfflineCopy()
                try? await Task.sleep(nanoseconds: 30_000_000_000) // 30 s
            }
        }
    }

    /// Subscribe to the server SSE scanner stream so admin notifications arrive instantly.
    private func dismissNotifBanner() {
        notifDismissTask?.cancel()
        withAnimation { showNotifBanner = false }
    }

    private func showNotifBannerWith(title: String, message: String) {
        notifBannerTitle = title
        notifBannerMsg   = message
        notifBannerIsChat = false
        withAnimation { showNotifBanner = true }
        notifDismissTask?.cancel()
        notifDismissTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 9_000_000_000)
            guard !Task.isCancelled else { return }
            withAnimation { showNotifBanner = false }
        }
    }

    // Same banner, but for an admin chat message — adds a reply field (see
    // NotificationBanner's showsReply), so no auto-dismiss timer: staff
    // should have time to type before it disappears on its own.
    private func showChatBannerWith(message: String) {
        notifBannerTitle = "Message from Admin"
        notifBannerMsg   = message
        notifBannerIsChat = true
        notifDismissTask?.cancel()
        withAnimation { showNotifBanner = true }
    }

    private func startNotifListener() {
        notifTask?.cancel()
        if scannerPairToken.isEmpty { scannerPairToken = UUID().uuidString }
        let eventId = selectedEventId()
        let scanLinkToken = scanLinkEvent?.token
        notifTask = Task.detached(priority: .background) { [pairToken = scannerPairToken, baseURL] in
            while !Task.isCancelled {
                var urlStr = "\(baseURL)/api/scan/stream/\(pairToken)?platform=ios-app"
                if let eid = eventId { urlStr += "&eventId=\(eid)" }
                if let scanLinkToken, !scanLinkToken.isEmpty { urlStr += "&scanLinkToken=\(scanLinkToken)" }
                guard let url = URL(string: urlStr) else { return }
                let request = URLRequest(url: url, timeoutInterval: .infinity)
                if let (bytes, _) = try? await URLSession.shared.bytes(for: request) {
                    var buffer = ""
                    do {
                        for try await byte in bytes {
                            if Task.isCancelled { break }
                            buffer += String(bytes: [byte], encoding: .utf8) ?? ""
                            while let range = buffer.range(of: "\n\n") {
                                let chunk = String(buffer[buffer.startIndex..<range.lowerBound])
                                buffer = String(buffer[range.upperBound...])
                                if chunk.hasPrefix("data: "),
                                   let data = chunk.dropFirst(6).data(using: .utf8),
                                   let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                                   let type = json["type"] as? String {

                                    if type == "notification", let message = json["message"] as? String {
                                        let title = json["title"] as? String ?? "Message from Admin"
                                        await MainActor.run {
                                            self.showNotifBannerWith(title: title, message: message)
                                        }
                                    } else if type == "chat_message", let text = json["text"] as? String,
                                              (json["direction"] as? String) == "to_scanner" {
                                        await MainActor.run {
                                            self.showChatBannerWith(message: text)
                                        }
                                    } else if type == "settings_update" {
                                        // Only patch a field this particular
                                        // update actually carries — e.g. the
                                        // room-chat toggle broadcasts with no
                                        // scanResultDurationMs key at all, and
                                        // treating its absence as `nil` would
                                        // wipe out an organiser's real override.
                                        let hasResultDuration = json.keys.contains("scanResultDurationMs")
                                        let ms = json["scanResultDurationMs"] as? Int
                                        let roomChatEnabled = json["roomChatEnabled"] as? Bool
                                        let offlineEnabled = json["offlineBackupEnabled"] as? Bool
                                        let offlineFallbackMs = json["offlineFallbackMs"] as? Int
                                        await MainActor.run {
                                            if hasResultDuration { self.applyLiveScanResultDuration(ms) }
                                            if let roomChatEnabled { self.applyLiveRoomChatEnabled(roomChatEnabled) }
                                            if let offlineEnabled { self.applyLiveOfflineBackup(offlineEnabled, fallbackMs: offlineFallbackMs) }
                                        }
                                    } else if type == "room_chat",
                                              let id = json["id"] as? String,
                                              let msgEventId = json["eventId"] as? String,
                                              let senderType = json["senderType"] as? String,
                                              let senderName = json["senderName"] as? String,
                                              let text = json["text"] as? String,
                                              let createdAt = json["createdAt"] as? String {
                                        let msg = RoomChatMessage(
                                            id: id, eventId: msgEventId, pairToken: json["pairToken"] as? String,
                                            senderType: senderType, senderName: senderName, text: text, createdAt: createdAt
                                        )
                                        await MainActor.run {
                                            RoomChatStore.shared.ingest(msg, mySenderPairToken: pairToken)
                                        }
                                    } else if type == "scan", let status = json["status"] as? String {
                                        if status == "checked_out",
                                           let regId = json["registrationId"] as? String {
                                            await MainActor.run {
                                                if regId == self.lastRegistrationId, self.scanResult?.status == .reentryExitPrompt {
                                                    // Same as handleConfirmCheckout — checkout() already
                                                    // played when this prompt appeared; just dismiss.
                                                    self.dismissExitOverlay()
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    } catch { /* stream ended — will reconnect */ }
                }
                if !Task.isCancelled {
                    try? await Task.sleep(nanoseconds: 5_000_000_000) // retry after 5s
                }
            }
        }
    }
}

// MARK: - Event Picker Sheet (Switch Event)

/// Full-screen-ish switcher reachable from the scanner banner — lists the
/// signed-in user's own events, and also accepts a pasted scan link/code so
/// switching to someone else's event doesn't require signing out first.
struct EventPickerSheet: View {
    var onSelectEvent: (Event) -> Void
    var onScanLink: (ScannerLinkInfo) -> Void

    @ObservedObject private var api = APIService.shared
    @Environment(\.dismiss) private var dismiss
    @State private var events: [Event] = []
    @State private var isLoading = false
    // True until the initial checkAuth() resolves — isAuthenticated defaults
    // to false at app launch and nothing guarantees it's been checked yet by
    // the time this sheet opens (e.g. opened from the Scanner tab before
    // ever visiting Manual Check-In or Settings), so trusting the flag as-is
    // could hide "Your Events" for an actually-signed-in user.
    @State private var isCheckingAuth = true
    @State private var codeInput = ""
    @State private var codeError: String?
    @State private var codeLoading = false
    @State private var showQRScan = false
    @State private var showDashboard = false
    @State private var showLogin = false

    var body: some View {
        if #available(iOS 16, *) {
            NavigationStack { sheetContent }
        } else {
            NavigationView { sheetContent }
        }
    }

    private var ungroupedEvents: [Event] { events.filter { $0.groupId == nil } }

    // Grouped events, in the order their groups first appear, each group's
    // events soonest first (ISO times sort as strings; undated ones last).
    private var eventGroups: [(id: String, name: String, events: [Event])] {
        var order: [String] = []
        var byGroup: [String: [Event]] = [:]
        for event in events {
            guard let gid = event.groupId else { continue }
            if byGroup[gid] == nil { order.append(gid) }
            byGroup[gid, default: []].append(event)
        }
        return order.map { gid in
            let list = (byGroup[gid] ?? []).sorted { ($0.time ?? "~") < ($1.time ?? "~") }
            return (id: gid, name: list.first?.groupName ?? "Event group", events: list)
        }
    }

    private static let pickerTimeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateStyle = .medium
        f.timeStyle = .short
        return f
    }()

    private func pickerTime(_ iso: String?) -> String? {
        guard let iso else { return nil }
        let withFraction = ISO8601DateFormatter()
        withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let date = withFraction.date(from: iso) ?? ISO8601DateFormatter().date(from: iso)
        return date.map { Self.pickerTimeFormatter.string(from: $0) }
    }

    @ViewBuilder
    private func eventRow(_ event: Event, showTime: Bool = false) -> some View {
        Button {
            onSelectEvent(event)
            dismiss()
        } label: {
            HStack(spacing: 10) {
                Circle()
                    .fill(colorFromHex(event.color) ?? Color.accentColor)
                    .frame(width: 9, height: 9)
                VStack(alignment: .leading, spacing: 2) {
                    Text(event.name)
                        .foregroundStyle(.primary)
                    if showTime, let when = pickerTime(event.time) {
                        Text(when)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder
    private var sheetContent: some View {
        List {
            if isCheckingAuth {
                Section {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("Checking sign-in…").foregroundStyle(.secondary)
                    }
                }
            } else if api.isAuthenticated {
                Section {
                    Button {
                        showDashboard = true
                    } label: {
                        Label("Open Web Dashboard", systemImage: "safari")
                    }
                }

                Section("Your Events") {
                    if isLoading && events.isEmpty {
                        ProgressView()
                    } else if events.isEmpty {
                        Text("No events yet.").foregroundStyle(.secondary)
                    } else if ungroupedEvents.isEmpty {
                        Text("All your events are in groups below.").foregroundStyle(.secondary)
                    } else {
                        ForEach(ungroupedEvents) { event in
                            eventRow(event)
                        }
                    }
                }

                // One section per event group: pick the event you're on, then
                // scan anyone's group pass and it checks into that event.
                ForEach(eventGroups, id: \.id) { group in
                    Section(header: Text("Group: \(group.name)"),
                            footer: Text("Group passes work at whichever of these events you choose.")) {
                        ForEach(group.events) { event in
                            eventRow(event, showTime: true)
                        }
                    }
                }
            } else {
                Section {
                    Button {
                        showLogin = true
                    } label: {
                        Label("Sign In to See Your Events", systemImage: "person.crop.circle")
                    }
                }
            }

            Section("Enter a Scan Code") {
                TextField("Scan link or code", text: $codeInput)
                    .autocapitalization(.none)
                    .disableAutocorrection(true)
                if let codeError {
                    Text(codeError).foregroundStyle(.red).font(.footnote)
                }
                Button {
                    submitCode(codeInput)
                } label: {
                    if codeLoading {
                        ProgressView()
                    } else {
                        Text("Continue")
                    }
                }
                .disabled(codeLoading || codeInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                Button {
                    showQRScan = true
                } label: {
                    Label("Scan QR Instead", systemImage: "qrcode.viewfinder")
                }
            }
        }
        .navigationTitle("Switch Event")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button("Cancel") { dismiss() }
            }
        }
        .task { await refreshAuthAndEvents() }
        .onChange(of: api.isAuthenticated) { authenticated in
            if authenticated {
                showLogin = false
                Task { await loadEvents() }
            }
        }
        .sheet(isPresented: $showQRScan) {
            QuickScanSheet { scanned in submitCode(scanned) }
        }
        .sheet(isPresented: $showDashboard) {
            DashboardWebSheet()
        }
        .sheet(isPresented: $showLogin) {
            LoginView(switchToScanner: { showLogin = false })
        }
    }

    private func refreshAuthAndEvents() async {
        isCheckingAuth = true
        await api.checkAuth()
        isCheckingAuth = false
        await loadEvents()
    }

    private func loadEvents() async {
        guard api.isAuthenticated else { return }
        isLoading = true
        events = (try? await api.getEvents()) ?? []
        isLoading = false
    }

    private func colorFromHex(_ hex: String?) -> Color? {
        guard var s = hex?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
        if s.hasPrefix("#") { s.removeFirst() }
        guard s.count == 6, let value = UInt32(s, radix: 16) else { return nil }
        return Color(
            red: Double((value >> 16) & 0xFF) / 255,
            green: Double((value >> 8) & 0xFF) / 255,
            blue: Double(value & 0xFF) / 255
        )
    }

    private func extractToken(from raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed),
              let comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return trimmed
        }
        if let queryToken = comps.queryItems?.first(where: { $0.name == "scanToken" })?.value, !queryToken.isEmpty {
            return queryToken
        }
        let segments = comps.path.split(separator: "/")
        if comps.path.contains("/scan/"), let last = segments.last {
            return String(last)
        }
        return trimmed
    }

    private func submitCode(_ raw: String) {
        let token = extractToken(from: raw)
        guard !token.isEmpty else { return }
        codeError = nil
        codeLoading = true
        Task {
            do {
                let info = try await APIService.shared.resolveScannerLink(token: token)
                await MainActor.run {
                    codeLoading = false
                    onScanLink(info)
                    dismiss()
                }
            } catch {
                await MainActor.run {
                    codeLoading = false
                    codeError = error.localizedDescription
                }
            }
        }
    }
}

// MARK: - Quick QR Scan Sheet

/// A minimal one-shot camera scanner used only to read a scan-link QR code
/// as an alternative to typing it in — not the main ticket scanner loop.
struct QuickScanSheet: View {
    var onCode: (String) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var isScanning = true

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            CameraPreviewView(isScanning: $isScanning) { code in
                guard isScanning else { return }
                isScanning = false
                onCode(code)
                dismiss()
            }
            .ignoresSafeArea()

            VStack {
                HStack {
                    Spacer()
                    Button {
                        dismiss()
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 28))
                            .foregroundStyle(.white, .black.opacity(0.4))
                    }
                    .padding()
                }
                Spacer()
                RoundedRectangle(cornerRadius: 12)
                    .strokeBorder(Color.white.opacity(0.7), lineWidth: 3)
                    .frame(width: 240, height: 240)
                Spacer()
                Text("Point the camera at the scan code")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.white)
                    .padding(.bottom, 40)
            }
        }
    }
}

// MARK: - Scan Result Model

struct ScanResult: Equatable {
    enum Status { case success, alreadyUsed, expired, reentryExitPrompt, reentryEnter, checkedOut, error }
    let status: Status
    let title: String
    let name: String
    let firstName: String?
    let email: String?
    let eventName: String?
    let customFields: [String: String]?
    let usedAt: String?
    let registrationId: String?
    /// Set when the verdict came from the offline copy rather than the server.
    var offlineNote: String? = nil

    init(status: Status, title: String, name: String = "", firstName: String? = nil, email: String? = nil, eventName: String? = nil, customFields: [String: String]? = nil) {
        self.status = status; self.title = title; self.name = name
        self.firstName = firstName; self.email = email; self.eventName = eventName
        self.customFields = customFields; self.usedAt = nil; self.registrationId = nil
    }

    init(from response: ValidateResponse, status: Status, title: String) {
        self.status = status
        self.title = title
        self.name = response.name ?? "Guest"
        self.firstName = response.firstName
        self.email = response.email
        self.eventName = response.eventName
        self.customFields = response.customFields
        self.usedAt = response.used_at
        self.registrationId = response.registrationId
    }
}

/// Which of the server and the offline copy answered a scan first — only
/// the first one gets to put a verdict on screen.
@MainActor
final class ScanRace {
    var answered = false
    var fallback: Task<Void, Never>?
}

enum EventAccessIssue: Equatable {
    case notSignedIn(eventName: String)
    case noAccess(eventName: String)

    var eventName: String {
        switch self {
        case .notSignedIn(let name), .noAccess(let name): return name
        }
    }

    var title: String {
        switch self {
        case .notSignedIn: return "Not Signed In"
        case .noAccess: return "No Access to This Event"
        }
    }

    var message: String {
        switch self {
        case .notSignedIn:
            return "You're not signed in, but this scanner is set to \"\(eventName)\". Sign in to keep scanning for it, or switch to a different event."
        case .noAccess:
            return "This account doesn't have access to \"\(eventName)\". Switch accounts, or pick a different event."
        }
    }

    var primaryButtonLabel: String {
        switch self {
        case .notSignedIn: return "Sign In"
        case .noAccess: return "Switch Account"
        }
    }
}

struct EventAccessIssueOverlay: View {
    let issue: EventAccessIssue
    var onSwitchEvent: () -> Void
    var onSwitchAccount: () -> Void

    var body: some View {
        ZStack {
            Color.black.opacity(0.92).ignoresSafeArea()

            VStack(spacing: 14) {
                Image(systemName: "exclamationmark.shield.fill")
                    .font(.system(size: 44))
                    .foregroundStyle(.orange)
                    .padding(.bottom, 4)

                Text(issue.title)
                    .font(.system(size: 22, weight: .bold))
                    .foregroundStyle(.white)
                    .multilineTextAlignment(.center)

                Text(issue.message)
                    .font(.system(size: 15))
                    .foregroundStyle(.white.opacity(0.7))
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 12)

                VStack(spacing: 10) {
                    Button(action: onSwitchAccount) {
                        Text(issue.primaryButtonLabel)
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 13)
                            .background(Color(red: 0.77, green: 0.16, blue: 0.29), in: RoundedRectangle(cornerRadius: 12))
                    }
                    Button(action: onSwitchEvent) {
                        Text("Switch Event")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 13)
                            .background(.white.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
                    }
                }
                .padding(.top, 8)
            }
            .padding(28)
            .frame(maxWidth: 340)
        }
    }
}

/// The scan that has been read and sent but not yet answered.
struct PendingScan: Equatable {
    /// Which scan this belongs to, so a reply for an earlier code can't take
    /// down a later code's overlay.
    let token: String
    var isSlow = false
}

/// Shown between reading a QR code and hearing back about it.
///
/// Deliberately dimmed and neutral rather than a full colour wash: the three
/// coloured full-screen states (green/amber/red) each mean a verdict has been
/// reached, and this one exists precisely because none has. The camera stays
/// visible behind it so it reads as "working on it", not "stopped".
struct ScanPendingOverlay: View {
    let isSlow: Bool

    var body: some View {
        ZStack {
            Color.black.opacity(0.55).ignoresSafeArea()
            VStack(spacing: 16) {
                ProgressView()
                    .progressViewStyle(CircularProgressViewStyle(tint: .white))
                    .scaleEffect(1.8)
                Text("Checking ticket…")
                    .font(.system(size: 22, weight: .bold, design: .rounded))
                    .foregroundStyle(.white)
                if isSlow {
                    // Only appears once the wait is long enough to be worth
                    // explaining. Saying "slow connection" on every scan would
                    // train people to ignore it on the one that matters.
                    VStack(spacing: 4) {
                        Label("Slow connection", systemImage: "wifi.exclamationmark")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(.orange)
                        Text("Still waiting on the server — don't scan again yet.")
                            .font(.system(size: 13))
                            .foregroundStyle(.white.opacity(0.75))
                            .multilineTextAlignment(.center)
                    }
                    .padding(.horizontal, 40)
                    .transition(.opacity)
                }
            }
        }
    }
}

struct ScanFlashOverlay: View {
    let result: ScanResult

    private var color: Color {
        switch result.status {
        case .success, .reentryEnter:  return Color(red: 0.07, green: 0.53, blue: 0.25)
        case .checkedOut:              return Color(red: 0.15, green: 0.39, blue: 0.92)
        case .alreadyUsed, .expired, .reentryExitPrompt: return Color(red: 0.75, green: 0.37, blue: 0.06)
        case .error:                   return Color(red: 0.72, green: 0.12, blue: 0.12)
        }
    }

    private var icon: String {
        switch result.status {
        case .success, .reentryEnter: return "checkmark.circle.fill"
        case .checkedOut:             return "arrow.uturn.left.circle.fill"
        case .alreadyUsed, .expired:  return "exclamationmark.circle.fill"
        default:                      return "xmark.circle.fill"
        }
    }

    var body: some View {
        ZStack {
            color.ignoresSafeArea()
            VStack(spacing: 20) {
                Image(systemName: icon)
                    .font(.system(size: 80, weight: .bold))
                    .foregroundStyle(.white)
                Text(result.firstName ?? result.name)
                    .font(.system(size: 42, weight: .bold, design: .rounded))
                    .foregroundStyle(.white)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 32)
                Text(result.title)
                    .font(.system(size: 20, weight: .semibold))
                    .foregroundStyle(.white.opacity(0.8))

                // Custom fields (e.g. T-Shirt Size) — a plain stacked list,
                // same width as everything else here. Never side-by-side
                // with anything, so it can't balloon into a two-column
                // layout on events with several fields.
                if let fields = result.customFields, !fields.isEmpty {
                    VStack(spacing: 8) {
                        ForEach(fields.sorted(by: { $0.key < $1.key }), id: \.key) { key, value in
                            HStack {
                                Text(key)
                                    .font(.system(size: 15, weight: .semibold))
                                    .foregroundStyle(.white.opacity(0.7))
                                Spacer()
                                Text(value)
                                    .font(.system(size: 15, weight: .medium))
                                    .foregroundStyle(.white)
                            }
                            .padding(.horizontal, 20)
                            .padding(.vertical, 8)
                            .background(.white.opacity(0.15), in: RoundedRectangle(cornerRadius: 10))
                        }
                    }
                    .padding(.horizontal, 32)
                    .padding(.top, 4)
                }

                if let note = result.offlineNote {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "wifi.slash")
                        Text(note).multilineTextAlignment(.leading)
                    }
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .background(Color.black.opacity(0.25), in: RoundedRectangle(cornerRadius: 14))
                    .padding(.horizontal, 28)
                    .padding(.top, 4)
                }
            }
        }
    }
}

// MARK: - In-App Notification Banner

struct NotificationBanner: View {
    let title: String
    let message: String
    let onDismiss: () -> Void
    var showsReply: Bool = false
    var onSendReply: ((String) -> Void)? = nil

    @State private var replyText = ""
    @State private var replySent = false

    var body: some View {
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 0) {
                Button(action: onDismiss) {
                    HStack(alignment: .top, spacing: 12) {
                        RoundedRectangle(cornerRadius: 8)
                            .fill(LinearGradient(colors: [Color(red: 0.39, green: 0.40, blue: 0.95), Color(red: 0.51, green: 0.55, blue: 0.97)], startPoint: .topLeading, endPoint: .bottomTrailing))
                            .frame(width: 36, height: 36)
                            .overlay(
                                Image(systemName: "bell.fill")
                                    .font(.system(size: 16, weight: .semibold))
                                    .foregroundStyle(.white)
                            )
                        VStack(alignment: .leading, spacing: 3) {
                            HStack {
                                Text("WTS TICKETS")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(.white.opacity(0.45))
                                Spacer()
                                Text("tap to dismiss")
                                    .font(.system(size: 11))
                                    .foregroundStyle(.white.opacity(0.25))
                            }
                            Text(title)
                                .font(.system(size: 14, weight: .bold))
                                .foregroundStyle(.white)
                            Text(message)
                                .font(.system(size: 14))
                                .foregroundStyle(.white.opacity(0.85))
                                .multilineTextAlignment(.leading)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .buttonStyle(.plain)

                // Kept outside the Button above so typing/tapping Send here
                // doesn't also trigger the banner's dismiss action.
                if showsReply {
                    if replySent {
                        Text("Reply sent")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(Color.green.opacity(0.85))
                            .padding(.top, 10)
                    } else {
                        HStack(spacing: 8) {
                            TextField("Reply…", text: $replyText)
                                .textFieldStyle(.plain)
                                .font(.system(size: 14))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 11)
                                .padding(.vertical, 8)
                                .background(Color.white.opacity(0.1))
                                .clipShape(RoundedRectangle(cornerRadius: 9))
                                .submitLabel(.send)
                                .onSubmit(sendReply)
                            Button(action: sendReply) {
                                Text("Send")
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 8)
                                    .background(Color(red: 0.39, green: 0.40, blue: 0.95))
                                    .clipShape(RoundedRectangle(cornerRadius: 9))
                            }
                            .buttonStyle(.plain)
                            .disabled(replyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        }
                        .padding(.top, 10)
                    }
                }
            }
            .padding(14)
            .background(.ultraThinMaterial)
            .background(Color.black.opacity(0.6))
            .clipShape(RoundedRectangle(cornerRadius: 20))
            .overlay(RoundedRectangle(cornerRadius: 20).strokeBorder(.white.opacity(0.12), lineWidth: 1))
            .shadow(color: .black.opacity(0.4), radius: 16, y: 8)
            .padding(.horizontal, 12)
            .padding(.top, 8)
            Spacer()
        }
    }

    private func sendReply() {
        let text = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        onSendReply?(text)
        withAnimation { replySent = true }
    }
}

// MARK: - Full-Screen Result Overlay (exit confirm only)

struct ScanResultOverlay: View {
    let result: ScanResult
    var onConfirmCheckout: (() -> Void)? = nil
    var onCancel: (() -> Void)? = nil

    var overlayColor: Color {
        switch result.status {
        case .success, .reentryEnter: return .green
        case .checkedOut: return Color(red: 0.15, green: 0.39, blue: 0.92)
        case .alreadyUsed, .expired, .reentryExitPrompt: return Color(red: 0.9, green: 0.5, blue: 0.1)
        case .error: return .red
        }
    }

    var icon: String {
        switch result.status {
        case .success: return "checkmark.circle.fill"
        case .reentryEnter: return "arrow.right.circle.fill"
        case .checkedOut: return "arrow.uturn.left.circle.fill"
        case .alreadyUsed, .expired: return "exclamationmark.circle.fill"
        case .reentryExitPrompt: return "door.left.hand.open"
        case .error: return "xmark.circle.fill"
        }
    }

    var body: some View {
        ZStack {
            overlayColor.opacity(0.92).ignoresSafeArea()

            VStack(spacing: 0) {
                Spacer()

                // Icon + name
                VStack(spacing: 12) {
                    Image(systemName: icon)
                        .font(.system(size: 64))
                        .foregroundStyle(.white)

                    Text(result.title)
                        .font(.system(size: 22, weight: .semibold))
                        .foregroundStyle(.white.opacity(0.85))

                    Text(result.firstName ?? result.name)
                        .font(.system(size: 38, weight: .bold))
                        .foregroundStyle(.white)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)

                    if let email = result.email {
                        Text(email)
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(.white.opacity(0.75))
                    }

                    if let eventName = result.eventName {
                        Text(eventName)
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(.white.opacity(0.7))
                            .padding(.top, 2)
                    }
                }

                // Custom fields
                if let fields = result.customFields, !fields.isEmpty {
                    VStack(spacing: 8) {
                        ForEach(fields.sorted(by: { $0.key < $1.key }), id: \.key) { key, value in
                            HStack {
                                Text(key)
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(.white.opacity(0.7))
                                Spacer()
                                Text(value)
                                    .font(.system(size: 14, weight: .medium))
                                    .foregroundStyle(.white)
                            }
                            .padding(.horizontal, 20)
                            .padding(.vertical, 6)
                            .background(.white.opacity(0.15), in: RoundedRectangle(cornerRadius: 10))
                        }
                    }
                    .padding(.horizontal, 32)
                    .padding(.top, 20)
                }

                if let usedAt = result.usedAt, result.status == .alreadyUsed {
                    Text("Scanned \(formattedDate(usedAt))")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(.white.opacity(0.65))
                        .padding(.top, 12)
                }

                Spacer()

                // Action buttons — exit confirm only
                VStack(spacing: 12) {
                    if let onConfirmCheckout {
                        Button(action: onConfirmCheckout) {
                            Text("Confirm Check-Out")
                                .font(.system(size: 17, weight: .bold))
                                .foregroundStyle(overlayColor)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 14)
                                .background(.white.opacity(0.9), in: RoundedRectangle(cornerRadius: 14))
                        }
                    }
                    if let onCancel {
                        Button(action: onCancel) {
                            Text("Cancel")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(.white.opacity(0.75))
                        }
                    }
                }
                .padding(.horizontal, 32)
                .padding(.bottom, 56)
            }
        }
    }

    private func formattedDate(_ iso: String) -> String {
        let parser = ISO8601DateFormatter()
        guard let date = parser.date(from: iso) else { return iso }
        let fmt = DateFormatter()
        fmt.dateStyle = .short
        fmt.timeStyle = .short
        return fmt.string(from: date)
    }
}

// MARK: - Ticket Detail Sheet

struct TicketDetailSheet: View {
    let result: ScanResult
    @Environment(\.dismiss) private var dismiss

    var statusColor: Color {
        switch result.status {
        case .success, .reentryEnter: return .green
        case .checkedOut: return Color(red: 0.15, green: 0.39, blue: 0.92)
        default: return Color(red: 0.9, green: 0.5, blue: 0.1)
        }
    }

    @ViewBuilder
    private var content: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {

                // Status badge + name
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        Image(systemName: (result.status == .success || result.status == .reentryEnter) ? "checkmark.circle.fill" : result.status == .checkedOut ? "arrow.uturn.left.circle.fill" : "exclamationmark.circle.fill")
                            .foregroundStyle(statusColor)
                        Text(result.title)
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(statusColor)
                    }

                    Text(result.name)
                        .font(.system(size: 28, weight: .bold))

                    if let email = result.email {
                        Text(email)
                            .font(.system(size: 15))
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(.top, 4)

                Divider()

                if let eventName = result.eventName {
                    DetailRow(label: "Event", value: eventName)
                }

                if let usedAt = result.usedAt {
                    DetailRow(label: "Checked In", value: formattedDate(usedAt))
                }

                if let fields = result.customFields, !fields.isEmpty {
                    Divider()
                    Text("Additional Info")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .textCase(.uppercase)

                    ForEach(fields.sorted(by: { $0.key < $1.key }), id: \.key) { key, value in
                        DetailRow(label: key, value: value)
                    }
                }
                
                if result.usedAt != nil, let regId = result.registrationId {
                    Divider()
                    Button(role: .destructive) {
                        Task {
                            try? await APIService.shared.undoCheckIn(registrationId: regId)
                            await MainActor.run {
                                dismiss()
                            }
                        }
                    } label: {
                        HStack {
                            Image(systemName: "arrow.uturn.backward.circle.fill")
                            Text("Undo Check-In")
                                .fontWeight(.semibold)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 14)
                        .background(Color.red.opacity(0.1))
                        .cornerRadius(12)
                    }
                    .padding(.top, 8)
                }
            }
            .padding(24)
        }
        .navigationTitle("Ticket Details")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Done") { dismiss() }
            }
        }
    }

    var body: some View {
        if #available(iOS 16.0, *) {
            NavigationStack { content }
        } else {
            NavigationView { content }
        }
    }

    private func formattedDate(_ iso: String) -> String {
        let parser = ISO8601DateFormatter()
        guard let date = parser.date(from: iso) else { return iso }
        let fmt = DateFormatter()
        fmt.dateStyle = .medium
        fmt.timeStyle = .short
        return fmt.string(from: date)
    }
}

private struct DetailRow: View {
    let label: String
    let value: String

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(.secondary)
                .textCase(.uppercase)
            Text(value)
                .font(.system(size: 16))
        }
    }
}

// MARK: - Sound & Haptic Feedback

class CheckInFeedback {
    static let shared = CheckInFeedback()
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private let format: AVAudioFormat

    private init() {
        engine.attach(player)
        format = AVAudioFormat(standardFormatWithSampleRate: 44100, channels: 1)!
        engine.connect(player, to: engine.mainMixerNode, format: format)
        try? engine.start()
    }

    /// 2 quick impact taps + ascending C5→A5 sine tones (matches website success)
    func success() {
        let gen = UIImpactFeedbackGenerator(style: .rigid)
        gen.impactOccurred()
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 100_000_000)
            gen.impactOccurred()
        }
        scheduleNote(frequency: 523.25, duration: 0.18, volume: 0.45)
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 180_000_000)
            self.scheduleNote(frequency: 880, duration: 0.28, volume: 0.45)
        }
    }

    /// Long vibration + descending A3→A#2 square tones (matches website error)
    func alreadyUsed() {
        AudioServicesPlaySystemSound(kSystemSoundID_Vibrate)
        scheduleNote(frequency: 220, duration: 0.15, volume: 0.5, square: true)
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 180_000_000)
            self.scheduleNote(frequency: 180, duration: 0.28, volume: 0.5, square: true)
        }
    }

    /// Soft haptic tap + descending sine tones C5→G4 (matches website
    /// 'checkout' sound) — plays when the reentry-exit prompt appears, not
    /// on confirm, same as the website. Distinct from alreadyUsed()'s harsh
    /// square-wave alert: this is an expected, neutral prompt asking a
    /// question, not a rejection.
    func checkout() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        scheduleNote(frequency: 523.25, duration: 0.18, volume: 0.35)
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 160_000_000)
            self.scheduleNote(frequency: 392, duration: 0.26, volume: 0.35)
        }
    }

    /// Error haptic + descending square tones
    func error() {
        UINotificationFeedbackGenerator().notificationOccurred(.error)
        scheduleNote(frequency: 220, duration: 0.15, volume: 0.5, square: true)
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 180_000_000)
            self.scheduleNote(frequency: 180, duration: 0.28, volume: 0.5, square: true)
        }
    }

    private func scheduleNote(frequency: Float, duration: Double, volume: Float, square: Bool = false) {
        let sampleRate = 44100.0
        let totalFrames = Int(sampleRate * duration)
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(totalFrames)) else { return }
        buffer.frameLength = AVAudioFrameCount(totalFrames)
        let data = buffer.floatChannelData![0]
        let fadeStart = Int(Double(totalFrames) * 0.65)
        for i in 0..<totalFrames {
            let t = Float(i) / Float(sampleRate)
            let raw: Float = square
                ? (sinf(2.0 * .pi * frequency * t) >= 0 ? 1.0 : -1.0)
                : sinf(2.0 * .pi * frequency * t)
            let fade: Float = i < fadeStart ? 1.0 : Float(totalFrames - i) / Float(totalFrames - fadeStart)
            data[i] = raw * volume * fade
        }
        player.scheduleBuffer(buffer)
        if !player.isPlaying { player.play() }
    }
}

// MARK: - Camera Preview

struct CameraPreviewView: UIViewRepresentable {
    @Binding var isScanning: Bool
    let onCode: (String) -> Void

    func makeUIView(context: Context) -> CameraView {
        let view = CameraView()
        view.backgroundColor = .black
        view.setup(coordinator: context.coordinator)
        return view
    }

    func updateUIView(_ uiView: CameraView, context: Context) {
        let session = context.coordinator.session
        if isScanning && !(session?.isRunning ?? false) {
            DispatchQueue.global(qos: .userInitiated).async { session?.startRunning() }
        } else if !isScanning && (session?.isRunning ?? false) {
            DispatchQueue.global(qos: .userInitiated).async { session?.stopRunning() }
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(onCode: onCode)
    }

    // UIView subclass so layoutSubviews keeps preview layer sized and oriented correctly
    class CameraView: UIView {
        var previewLayer: AVCaptureVideoPreviewLayer?

        func setup(coordinator: Coordinator) {
            let session = AVCaptureSession()
            coordinator.session = session

            guard let device = AVCaptureDevice.default(for: .video),
                  let input = try? AVCaptureDeviceInput(device: device),
                  session.canAddInput(input) else { return }
            session.addInput(input)

            let output = AVCaptureMetadataOutput()
            if session.canAddOutput(output) {
                session.addOutput(output)
                output.setMetadataObjectsDelegate(coordinator, queue: .main)
                output.metadataObjectTypes = [.qr]
            }

            let preview = AVCaptureVideoPreviewLayer(session: session)
            preview.videoGravity = .resizeAspectFill
            layer.addSublayer(preview)
            previewLayer = preview
            coordinator.previewLayer = preview

            DispatchQueue.global(qos: .userInitiated).async { session.startRunning() }
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            previewLayer?.frame = bounds
            updateVideoOrientation()
        }

        private func updateVideoOrientation() {
            guard let connection = previewLayer?.connection else { return }
            if #available(iOS 17.0, *) {
                guard connection.isVideoRotationAngleSupported(90) else { return }
                let angle: CGFloat
                switch window?.windowScene?.interfaceOrientation {
                case .landscapeLeft:           angle = 180
                case .landscapeRight:          angle = 0
                case .portraitUpsideDown:      angle = 270
                default:                       angle = 90   // portrait (default)
                }
                connection.videoRotationAngle = angle
            } else {
                guard connection.isVideoOrientationSupported else { return }
                switch window?.windowScene?.interfaceOrientation {
                case .landscapeLeft:           connection.videoOrientation = .landscapeLeft
                case .landscapeRight:          connection.videoOrientation = .landscapeRight
                case .portraitUpsideDown:      connection.videoOrientation = .portraitUpsideDown
                default:                       connection.videoOrientation = .portrait
                }
            }
        }
    }

    class Coordinator: NSObject, AVCaptureMetadataOutputObjectsDelegate {
        var session: AVCaptureSession?
        var previewLayer: AVCaptureVideoPreviewLayer?
        let onCode: (String) -> Void

        init(onCode: @escaping (String) -> Void) {
            self.onCode = onCode
        }

        func metadataOutput(_ output: AVCaptureMetadataOutput,
                            didOutput metadataObjects: [AVMetadataObject],
                            from connection: AVCaptureConnection) {
            guard let object = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
                  let code = object.stringValue, !code.isEmpty else { return }
            onCode(code)
        }
    }
}
