import SwiftUI

struct PrescriptionsView: View {
    var body: some View {
        VStack {
            RowLink(title: "Order a prescription") {
                OrderStepOneView()
            }
            WebView(url: URL(string: "https://example.org/medicines")!)
        }
    }
}
