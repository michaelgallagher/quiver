import SwiftUI

// Standard SwiftUI NavigationLink forms that the parser does not detect yet.
struct StandardLinksView: View {
    var body: some View {
        List {
            NavigationLink("Title form") {
                TitleFormDestinationView()
            }
            NavigationLink(destination: DestinationArgumentView()) {
                Text("Destination argument form")
            }
        }
    }
}
