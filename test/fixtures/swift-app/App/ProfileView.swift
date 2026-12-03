import SwiftUI

struct ProfileView: View {
    @State private var showSettings = false

    var body: some View {
        NavigationStack {
            Button("Settings") { showSettings = true }
                .fullScreenCover(isPresented: $showSettings) {
                    SettingsView()
                }
        }
    }
}
