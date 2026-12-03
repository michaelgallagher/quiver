import SwiftUI

struct BookAppointmentView: View {
    var body: some View {
        NavigationLink {
            BookingConfirmedView()
        } label: {
            Text("Confirm")
        }
    }
}
