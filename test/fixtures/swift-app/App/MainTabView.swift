import SwiftUI

struct MainTabView: View {
    var body: some View {
        TabView {
            HomeView()
                .tabItem { Label("Home", systemImage: "house") }
            MessagesView()
                .tabItem { Label("Messages", systemImage: "envelope") }
            ProfileView()
                .tabItem { Label("Profile", systemImage: "person") }
        }
    }
}
