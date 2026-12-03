import SwiftUI

struct OrderStepOneView: View {
    var body: some View {
        NavigationStack {
            NHSNavigationButton(title: "Continue") {
                OrderStepTwoView()
            }
        }
    }
}
