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

struct MessagesView_Previews: PreviewProvider {
    static var previews: some View {
        NavigationStack {
            NavigationLink {
                BookingConfirmedView()
            } label: {
                Text("Preview-only link")
            }
        }
    }
}
