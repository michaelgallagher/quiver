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

// A screen whose links live in a helper view drawn in the same file.
struct ReminderView: View {
    var body: some View {
        ReminderContent()
    }
}

struct ReminderContent: View {
    var body: some View {
        NavigationLink("Settings") {
            ReminderSettingsView()
        }
    }
}

struct ReminderSettingsView: View {
    var body: some View {
        Text("Settings")
    }
}
