package com.example.gaps

object Routes {
    const val home = "home"
    const val messages = "messages"
    const val profile = "profile"
    const val appointments = "appointments"
    const val bookAppointment = "appointments/book"
    const val bookingConfirmed = "appointments/confirmed"
    const val messageDetail = "messages/{messageId}"
    const val settings = "settings"
}

sealed class BottomNavItem(val route: String, val label: String) {
    data object Home : BottomNavItem(Routes.home, "Home")
    data object Messages : BottomNavItem(Routes.messages, "Messages")
    data object Profile : BottomNavItem(Routes.profile, "Profile")
}
