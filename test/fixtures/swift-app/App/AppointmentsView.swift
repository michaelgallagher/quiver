import SwiftUI

struct AppointmentsView: View {
    var body: some View {
        List {
            NavigationLink {
                BookAppointmentView()
            } label: {
                Text("Book")
            }
            NavigationLink {
                PastAppointmentsView()
            } label: {
                Text("Past appointments")
            }
        }
    }
}
