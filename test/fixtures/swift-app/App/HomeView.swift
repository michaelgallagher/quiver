import SwiftUI

struct HomeView: View {
    @State private var showOrder = false

    var body: some View {
        NavigationStack {
            List {
                NavigationLink {
                    AppointmentsView()
                } label: {
                    Text("Appointments")
                }
                NavigationLink {
                    PrescriptionsView()
                } label: {
                    Text("Prescriptions")
                }
                Button("Order a repeat prescription") {
                    showOrder = true
                }
                WebLink(url: URL(string: "https://example.org/help")!)
            }
            .sheet(isPresented: $showOrder) {
                OrderStepOneView()
            }
        }
    }
}

// A preview that presents a sheet: not a link the app has.
#Preview("Home with settings open") {
    HomeView()
        .sheet(isPresented: .constant(true)) {
            SettingsView()
        }
}
