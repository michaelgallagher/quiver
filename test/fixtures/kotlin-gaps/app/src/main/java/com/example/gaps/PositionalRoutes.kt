package com.example.gaps

import androidx.compose.runtime.Composable
import androidx.navigation.NavHostController
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable

@Composable
fun AppNavigation(navController: NavHostController) {
    NavHost(navController = navController, startDestination = Routes.home) {
        composable(Routes.home) {
            HomeScreen(navController = navController)
        }
        composable(Routes.messages) {
            MessagesScreen(onOpenMessage = { id -> navController.navigate("messages/$id") })
        }
        composable(Routes.profile) {
            ProfileScreen(onSettings = { navController.navigate(Routes.settings) })
        }
        composable(Routes.appointments) {
            AppointmentsScreen(navController = navController)
        }
        composable(Routes.bookAppointment) {
            BookAppointmentScreen(onConfirm = { navController.navigate(Routes.bookingConfirmed) })
        }
        composable(Routes.bookingConfirmed) {
            BookingConfirmedScreen(onDone = { navController.navigate(Routes.home) })
        }
        composable(Routes.messageDetail) {
            MessageDetailScreen()
        }
        composable(Routes.settings) {
            SettingsScreen()
        }
    }
}
