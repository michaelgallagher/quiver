import SwiftUI

struct MessagesView: View {
    var body: some View {
        NavigationStack {
            List {
                NavigationLink {
                    MessageDetailView()
                } label: {
                    Text("Inbox message")
                }
            }
        }
    }
}
