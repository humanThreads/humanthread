import mysql from "mysql2/promise";

const connection = await mysql.createConnection({
  host: "internal.example.com",
  port: 3306,
  user: "claude",
  password: "Claude123!",
  multipleStatements: true,
});

try {
  await connection.query(
    "CREATE DATABASE IF NOT EXISTS `humanthread` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;",
  );
  console.log("database_ready: humanthread");
} finally {
  await connection.end();
}
