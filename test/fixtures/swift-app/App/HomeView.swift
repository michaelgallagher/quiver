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
