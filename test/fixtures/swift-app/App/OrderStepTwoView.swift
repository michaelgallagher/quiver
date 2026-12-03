import SwiftUI

struct OrderStepTwoView: View {
    var body: some View {
        NHSNavigationButton(title: "Continue") {
            OrderStepThreeView()
        }
    }
}
