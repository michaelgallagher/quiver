package com.example.app

import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.navigation.NavHostController

@Composable
fun HomeScreen(navController: NavHostController) {
    Button(onClick = { navController.navigate(Routes.appointments) }) {
        Text("Appointments")
    }
    Button(onClick = { navController.navigate(Routes.messages) }) {
        Text("Messages")
    }
}

@Composable
fun AppointmentsScreen(navController: NavHostController) {
    Button(onClick = { navController.navigate(Routes.bookAppointment) }) {
        Text("Book")
    }
}

@Composable
fun MessagesScreen(onOpenMessage: (String) -> Unit) {
    Button(onClick = { onOpenMessage("message-1") }) { Text("Open") }
}

@Composable
fun ProfileScreen(onSettings: () -> Unit) {
    Button(onClick = onSettings) { Text("Settings") }
}

@Composable
fun BookAppointmentScreen(onConfirm: () -> Unit) {
    Button(onClick = onConfirm) { Text("Confirm") }
}

@Composable
fun BookingConfirmedScreen(onDone: () -> Unit) {
    Button(onClick = onDone) { Text("Done") }
}

@Composable
fun MessageDetailScreen() {
    Text("Message")
}

@Composable
fun SettingsScreen() {
    Text("Settings")
}
