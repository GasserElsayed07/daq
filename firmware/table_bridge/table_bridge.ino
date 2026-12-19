/*
  Phase 0 table firmware. USB serial at 115200. No Bluetooth.

  Two drivers, one for the front wheels and one for the back wheels.
  Each wheel only spins forward or backward. The table turns by running
  one side forward and the other side backward.

  Each driver has six logic pins: ENA, IN1, IN2, ENB, IN3, IN4.

  Pin numbers are GPIO numbers, the same numbers printed as P13, P25, ...

  Driver 2 drives the front wheels. Driver 1 drives the back wheels.
  Left = IN1/IN2, right = IN3/IN4.

  Driver 2, front. Left and right are swapped from the driver labels.
  Front right is reversed so positive speed rolls forward.
    ENB  P19   IN3 P21   IN4 P4    front left  (motor 1)
    ENA  P18   IN1 P23   IN2 P22   front right (motor 2, reversed)
  Driver 1, back
    ENA  P13   IN1 P14   IN2 P32   back left   (motor 3)
    ENB  P25   IN3 P26   IN4 P27   back right  (motor 4)

  Change those numbers to match your wiring, then flash again.
  Leave the motor battery disconnected while flashing.

  Table moves send a mode and a speed. Forward and back run all four
  wheels. Clockwise leaves front left off. Counterclockwise leaves front
  right off. A corner move leaves the opposite wheel off and drives the
  other three toward that corner.
  Speed is clamped to -100..100. A hold (ms 0) stops if the cable goes
  quiet for 400 ms. A timed move stops itself.
*/

#include <Arduino.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>

// Driver 0 is driver 2 (front). Driver 1 is driver 1 (back).
// Channel A is ENA, IN1, IN2 (left). Channel B is ENB, IN3, IN4 (right).
static const int ENA_PIN[2] = {19, 13};
static const int IN1_PIN[2] = {21, 14};
static const int IN2_PIN[2] = {4, 32};
static const int ENB_PIN[2] = {18, 25};
static const int IN3_PIN[2] = {23, 26};
static const int IN4_PIN[2] = {22, 27};

// Front right and back right spin backward with the normal pin order.
static const bool FLIP_DIR[4] = {false, true, false, true};

static const int PWM_HZ = 1000;
static const int PWM_BITS = 8;
static const uint32_t WATCHDOG_MS = 400;

static char line[320];
static size_t lineLen = 0;
static bool lineOverflow = false;
static bool holding = false;
static bool timed = false;
static uint32_t moveDeadline = 0;
static uint32_t lastRx = 0;

int clamp100(int value) {
  if (value > 100) return 100;
  if (value < -100) return -100;
  return value;
}

int enablePin(int motor) {
  int driver = motor / 2;
  return (motor % 2 == 0) ? ENA_PIN[driver] : ENB_PIN[driver];
}

int dirPinA(int motor) {
  int driver = motor / 2;
  return (motor % 2 == 0) ? IN1_PIN[driver] : IN3_PIN[driver];
}

int dirPinB(int motor) {
  int driver = motor / 2;
  return (motor % 2 == 0) ? IN2_PIN[driver] : IN4_PIN[driver];
}

void writePwm(int motor, int duty) {
  if (duty < 0) duty = 0;
  if (duty > 255) duty = 255;
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcWrite(enablePin(motor), duty);
#else
  ledcWrite(motor, duty);
#endif
}

void writeMotor(int index, int speed) {
  int inA = dirPinA(index);
  int inB = dirPinB(index);
  if (FLIP_DIR[index]) speed = -speed;
  speed = clamp100(speed);
  if (speed == 0) {
    digitalWrite(inA, LOW);
    digitalWrite(inB, LOW);
    writePwm(index, 0);
    return;
  }
  bool forward = speed > 0;
  int magnitude = speed < 0 ? -speed : speed;
  digitalWrite(inA, forward ? HIGH : LOW);
  digitalWrite(inB, forward ? LOW : HIGH);
  writePwm(index, magnitude * 255 / 100);
}

void stopAll() {
  holding = false;
  timed = false;
  for (int i = 0; i < 4; i++) writeMotor(i, 0);
}

void armMotion(int ms) {
  if (ms <= 0) {
    timed = false;
    holding = true;
    return;
  }
  holding = false;
  timed = true;
  moveDeadline = millis() + (uint32_t)ms;
}

const char* skipSpace(const char* text) {
  while (*text == ' ' || *text == '\t' || *text == '\r' || *text == '\n') text++;
  return text;
}

const char* findValue(const char* json, const char* key) {
  char pattern[24];
  snprintf(pattern, sizeof(pattern), "\"%s\"", key);
  const char* found = strstr(json, pattern);
  if (!found) return nullptr;
  found += strlen(pattern);
  found = skipSpace(found);
  if (*found != ':') return nullptr;
  return skipSpace(found + 1);
}

bool extractInt(const char* json, const char* key, int* out) {
  const char* value = findValue(json, key);
  if (!value) return false;
  char* end = nullptr;
  long parsed = strtol(value, &end, 10);
  if (end == value) return false;
  *out = (int)parsed;
  return true;
}

bool extractBool(const char* json, const char* key, bool* out) {
  const char* value = findValue(json, key);
  if (!value) return false;
  if (strncmp(value, "true", 4) == 0) {
    *out = true;
    return true;
  }
  if (strncmp(value, "false", 5) == 0) {
    *out = false;
    return true;
  }
  return false;
}

bool extractQuoted(const char* json, const char* key, char* out, size_t outLen) {
  const char* value = findValue(json, key);
  if (!value || *value != '"') return false;
  value++;
  size_t used = 0;
  while (*value && *value != '"' && used + 1 < outLen) {
    out[used++] = *value++;
  }
  out[used] = '\0';
  return used > 0;
}

bool extractCmd(const char* json, char* out, size_t outLen) {
  return extractQuoted(json, "cmd", out, outLen);
}

void readInvert(const char* json, bool invert[4]) {
  for (int i = 0; i < 4; i++) invert[i] = false;
  const char* value = findValue(json, "invert");
  if (!value || *value != '[') return;
  value++;
  for (int i = 0; i < 4; i++) {
    value = skipSpace(value);
    if (strncmp(value, "true", 4) == 0) {
      invert[i] = true;
      value += 4;
    } else if (strncmp(value, "false", 5) == 0) {
      invert[i] = false;
      value += 5;
    } else {
      return;
    }
    value = skipSpace(value);
    if (*value == ',') value++;
  }
}

void handleMotor(const char* json) {
  int id = 0;
  int speed = 0;
  int ms = 0;
  bool invert = false;
  if (!extractInt(json, "id", &id) || id < 1 || id > 4) {
    Serial.println("{\"cmd\":\"error\",\"message\":\"bad motor id\"}");
    return;
  }
  extractInt(json, "speed", &speed);
  extractInt(json, "ms", &ms);
  extractBool(json, "invert", &invert);
  speed = clamp100(speed);
  if (invert) speed = -speed;
  if (ms < 0) ms = 0;
  if (speed == 0) {
    stopAll();
    Serial.println("{\"cmd\":\"ack\",\"op\":\"stop\"}");
    return;
  }
  for (int i = 0; i < 4; i++) {
    if (i + 1 != id) writeMotor(i, 0);
  }
  writeMotor(id - 1, speed);
  armMotion(ms);
  char ack[64];
  snprintf(ack, sizeof(ack), "{\"cmd\":\"ack\",\"op\":\"motor\",\"id\":%d}", id);
  Serial.println(ack);
}

bool fillModeSpeeds(const char* mode, int speed, int speeds[4]) {
  if (speed < 0) speed = -speed;
  speed = clamp100(speed);
  speeds[0] = 0;
  speeds[1] = 0;
  speeds[2] = 0;
  speeds[3] = 0;
  if (speed == 0) return false;
  if (strcmp(mode, "forward") == 0) {
    speeds[0] = speed;
    speeds[1] = speed;
    speeds[2] = speed;
    speeds[3] = speed;
    return true;
  }
  if (strcmp(mode, "back") == 0) {
    speeds[0] = -speed;
    speeds[1] = -speed;
    speeds[2] = -speed;
    speeds[3] = -speed;
    return true;
  }
  // Clockwise: front left stays off. Left back goes forward, right side goes back.
  if (strcmp(mode, "cw") == 0) {
    speeds[1] = -speed;
    speeds[2] = speed;
    speeds[3] = -speed;
    return true;
  }
  // Counterclockwise: front right stays off. Left side goes back, back right goes forward.
  if (strcmp(mode, "ccw") == 0) {
    speeds[0] = -speed;
    speeds[2] = -speed;
    speeds[3] = speed;
    return true;
  }
  // Corner moves leave the opposite wheel off.
  if (strcmp(mode, "frontRight") == 0) {
    speeds[0] = speed;
    speeds[1] = speed;
    speeds[3] = speed;
    return true;
  }
  if (strcmp(mode, "frontLeft") == 0) {
    speeds[0] = speed;
    speeds[1] = speed;
    speeds[2] = speed;
    return true;
  }
  if (strcmp(mode, "backLeft") == 0) {
    speeds[0] = -speed;
    speeds[2] = -speed;
    speeds[3] = -speed;
    return true;
  }
  if (strcmp(mode, "backRight") == 0) {
    speeds[1] = -speed;
    speeds[2] = -speed;
    speeds[3] = -speed;
    return true;
  }
  return false;
}

void handleDrive(const char* json) {
  int ms = 0;
  bool invert[4];
  extractInt(json, "ms", &ms);
  if (ms < 0) ms = 0;
  readInvert(json, invert);

  int speeds[4] = {0, 0, 0, 0};
  char mode[20];
  if (extractQuoted(json, "mode", mode, sizeof(mode))) {
    int speed = 0;
    extractInt(json, "speed", &speed);
    if (!fillModeSpeeds(mode, speed, speeds)) {
      stopAll();
      Serial.println("{\"cmd\":\"ack\",\"op\":\"stop\"}");
      return;
    }
  } else {
    int forward = 0;
    int rotate = 0;
    extractInt(json, "forward", &forward);
    extractInt(json, "rotate", &rotate);
    forward = clamp100(forward);
    rotate = clamp100(rotate);
    if (forward == 0 && rotate == 0) {
      stopAll();
      Serial.println("{\"cmd\":\"ack\",\"op\":\"stop\"}");
      return;
    }
    int left = clamp100(forward - rotate);
    int right = clamp100(forward + rotate);
    speeds[0] = left;
    speeds[1] = right;
    speeds[2] = left;
    speeds[3] = right;
  }

  for (int i = 0; i < 4; i++) {
    if (invert[i]) speeds[i] = -speeds[i];
    writeMotor(i, speeds[i]);
  }
  armMotion(ms);
  Serial.println("{\"cmd\":\"ack\",\"op\":\"drive\"}");
}

void handleLine(const char* json) {
  char cmd[16];
  if (!extractCmd(json, cmd, sizeof(cmd))) return;
  if (strcmp(cmd, "ping") == 0) {
    Serial.println("{\"cmd\":\"pong\"}");
    return;
  }
  if (strcmp(cmd, "stop") == 0) {
    stopAll();
    Serial.println("{\"cmd\":\"ack\",\"op\":\"stop\"}");
    return;
  }
  if (strcmp(cmd, "motor") == 0) {
    handleMotor(json);
    return;
  }
  if (strcmp(cmd, "drive") == 0) {
    handleDrive(json);
    return;
  }
  Serial.println("{\"cmd\":\"error\",\"message\":\"unknown command\"}");
}

void serviceMotion() {
  if (holding && (millis() - lastRx) > WATCHDOG_MS) {
    stopAll();
    Serial.println("{\"cmd\":\"ack\",\"op\":\"watchdog\"}");
  }
  if (timed && (int32_t)(millis() - moveDeadline) >= 0) {
    stopAll();
    Serial.println("{\"cmd\":\"ack\",\"op\":\"done\"}");
  }
}

void setup() {
  for (int driver = 0; driver < 2; driver++) {
    pinMode(ENA_PIN[driver], OUTPUT);
    pinMode(IN1_PIN[driver], OUTPUT);
    pinMode(IN2_PIN[driver], OUTPUT);
    pinMode(ENB_PIN[driver], OUTPUT);
    pinMode(IN3_PIN[driver], OUTPUT);
    pinMode(IN4_PIN[driver], OUTPUT);
    int channelA = driver * 2;
    int channelB = channelA + 1;
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
    ledcAttach(ENA_PIN[driver], PWM_HZ, PWM_BITS);
    ledcAttach(ENB_PIN[driver], PWM_HZ, PWM_BITS);
#else
    ledcSetup(channelA, PWM_HZ, PWM_BITS);
    ledcAttachPin(ENA_PIN[driver], channelA);
    ledcSetup(channelB, PWM_HZ, PWM_BITS);
    ledcAttachPin(ENB_PIN[driver], channelB);
#endif
  }
  stopAll();
  Serial.setRxBufferSize(1024);
  Serial.begin(115200);
  lastRx = millis();
  Serial.println("{\"cmd\":\"ready\"}");
}

void loop() {
  while (Serial.available()) {
    lastRx = millis();
    char next = (char)Serial.read();
    if (lineOverflow) {
      if (next == '\n') {
        lineOverflow = false;
        lineLen = 0;
      }
      continue;
    }
    if (next == '\n') {
      line[lineLen] = '\0';
      handleLine(line);
      lineLen = 0;
    } else if (next != '\r') {
      if (lineLen + 1 >= sizeof(line)) {
        lineOverflow = true;
        lineLen = 0;
      } else {
        line[lineLen++] = next;
      }
    }
  }
  serviceMotion();
}
