package com.example.app

import androidx.compose.runtime.Composable
import androidx.navigation.NavHostController
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable

@Composable
fun AppNavigation(navController: NavHostController) {
    NavHost(navController = navController, startDestination = Routes.home) {
        composable(route = Routes.home) {
            HomeScreen(navController = navController)
        }
        composable(route = Routes.messages) {
            MessagesScreen(onOpenMessage = { id -> navController.navigate("messages/$id") })
        }
        composable(route = Routes.profile) {
            ProfileScreen(onSettings = { navController.navigate(Routes.settings) })
        }
        composable(route = Routes.appointments) {
            AppointmentsScreen(navController = navController)
        }
        composable(route = Routes.bookAppointment) {
            BookAppointmentScreen(onConfirm = { navController.navigate(Routes.bookingConfirmed) })
        }
        composable(route = Routes.bookingConfirmed) {
            BookingConfirmedScreen(onDone = { navController.navigate(Routes.home) })
        }
        composable(route = Routes.messageDetail) {
            MessageDetailScreen()
        }
        composable(route = Routes.settings) {
            SettingsScreen()
        }
    }
}
