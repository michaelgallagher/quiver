import SwiftUI

// Development-only host view, used only by the preview below. Nothing in the
// app navigates to it, but its body links to a real screen.
struct ToolbarPreviewHost: View {
    var body: some View {
        NavigationStack {
            NavigationLink {
                MessagesView()
            } label: {
                Text("Messages")
            }
        }
    }
}

#Preview {
    ToolbarPreviewHost()
}
