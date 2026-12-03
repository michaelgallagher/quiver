import SwiftUI

struct AppointmentsView: View {
    var body: some View {
        List {
            NavigationLink("Book") {
                BookAppointmentView()
            }
            NavigationLink("Past appointments") {
                PastAppointmentsView()
            }
        }
    }
}

struct BookAppointmentView: View {
    var body: some View {
        NavigationLink("Confirm") {
            BookingConfirmedView()
        }
    }
}

struct BookingConfirmedView: View {
    var body: some View {
        Text("Booked")
    }
}

struct PastAppointmentsView: View {
    var body: some View {
        Text("None")
    }
}
