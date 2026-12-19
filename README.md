# Table calibration, phase 0

The laptop page talks to a Node server, and the server talks to the ESP32 over the USB cable. The phone is not in this step. Wheels only spin forward and backward. The table turns when the left side and the right side spin in opposite directions.

Keep the motor battery unplugged until the page shows **ESP answered**.

## Wire the two drivers

Each board is the usual six logic inputs: ENA, IN1, IN2, ENB, IN3, IN4. Channel A drives the left wheel. Channel B drives the right wheel.

Wire to the printed `P` label. `P13` is GPIO 13. Ground is any pin marked `GND`.

Driver 2 drives the front wheels. Left wheel is IN1/IN2. Right wheel is IN3/IN4.

| Pin on the driver | Wheel | Label on the ESP |
| --- | --- | --- |
| ENB | Front left speed | P19 |
| IN3 | Front left direction | P21 |
| IN4 | Front left direction | P4 |
| ENA | Front right speed | P18 |
| IN1 | Front right direction | P23 |
| IN2 | Front right direction | P22 |

Front right is reversed in the sketch, so a positive speed rolls that wheel forward.

Driver 1 drives the back wheels. Left wheel is IN1/IN2. Right wheel is IN3/IN4.

| Pin on the driver | Wheel | Label on the ESP |
| --- | --- | --- |
| ENA | Back left speed | P13 |
| IN1 | Back left direction | P14 |
| IN2 | Back left direction | P32 |
| ENB | Back right speed | P25 |
| IN3 | Back right direction | P26 |
| IN4 | Back right direction | P27 |

Ultrasonic pins (P15, P2, P12, P5, P17, P16) are not used during calibration.

These defaults live at the top of [firmware/table_bridge/table_bridge.ino](firmware/table_bridge/table_bridge.ino). If your wires land on different pins, change those six numbers per driver, then flash again.

Power:

- Motor battery positive goes to both driver motor-power inputs. Battery negative goes to both driver grounds.
- One ground wire from a driver ground to an ESP32 GND pin. The ESP32 USB port powers the board during this phase.
- Do not power the motors from the ESP32 5 V or 3.3 V pin, and do not tie a driver's 5 V pin to the ESP32.
- Remove the ENA and ENB jumpers so the ESP32 can control speed. Wire all six logic pins on each driver.

## Flash the ESP32

1. Install the [Arduino IDE](https://www.arduino.cc/en/software) and, in Boards Manager, the **esp32** package from Espressif.
2. Plug the ESP32 into the laptop. If it never appears as a COM port, install the CP2102 or CH340 driver that matches the chip next to the USB socket. A charge-only cable will not show a port.
3. Open `firmware/table_bridge/table_bridge.ino`. Select **ESP32 Dev Module** and the board's COM port.
4. Upload. When it finishes, close Serial Monitor so the Node server can open that same port.

## Start the server

Install [Node.js 20 LTS](https://nodejs.org/), then in this folder:

```powershell
npm install
npm start
```

Open http://127.0.0.1:3000

The page only listens on this laptop. Pick the COM port, press **Connect**, and wait about two seconds. Opening the port resets the board. **Ping** should come back in a few milliseconds, and the status line should say **ESP answered**.

Then connect the motor battery.

## Calibrate

1. Lift the table so the wheels can spin. Press **Stop all motors** if anything unexpected happens. Esc or Space does the same, unless you are typing in a field.
2. On each motor card, run speed `30` for `500` ms. Positive speed should be the direction that would push the table forward. If a wheel spins the other way, check **Invert** and run it again. Invert is remembered in the browser.
3. Put the table on the floor. Clear a straight path.
4. Under Table moves, set a speed and a duration. A click runs for that duration. Holding a button runs until you release it.
   - **Forward** and **Back** run all four wheels the same way.
   - **Rotate clockwise** leaves front left off. Back left goes forward, and both right wheels go backward.
   - **Rotate counterclockwise** leaves front right off. Both left wheels go backward, and back right goes forward.
   - **Move front right**, **Move front left**, **Move back left**, and **Move back right** each leave the opposite wheel off and drive the other three toward that corner.
5. After a timed run that the board accepts, type the distance in centimeters or the angle in degrees and press **Save measurement**. The page stores the rate scaled to full speed:

   `full speed rate = measured / seconds × (100 / speed)`

   Example: 10 cm in 1 second at speed 50 is 20 cm/s at full speed. The file is `data/calibration.json`.

These wheels cannot slide the table sideways. A corner move is the three-wheel approximation of that diagonal.

## If something fails

- **No COM ports:** try another USB cable and the board driver. Press Refresh on the page.
- **Port is in use:** close the Arduino Serial Monitor, then connect again.
- **Cable open, ESP silent:** the calibration sketch is not running, or the board is still booting. Press Ping again.
- **The wrong wheel moves:** that motor's pins are swapped with another wheel. Change the pin arrays so id 1 is the front-left wheel, 2 front-right, 3 back-left, 4 back-right.
- **Rotate goes the wrong way:** fix Invert on each wheel first, so positive speed is table-forward. Clockwise only means left forward and right backward after that.

Ctrl+C in the server window sends a stop before it exits.

## What the cable carries

One JSON line per command, 115200 baud.

- `{"cmd":"ping"}` → `{"cmd":"pong"}`
- `{"cmd":"motor","id":1,"speed":30,"ms":500,"invert":false}` jogs one wheel, then stops
- `{"cmd":"drive","mode":"forward","speed":40,"ms":1000,"invert":[false,false,false,false]}`
- `{"cmd":"stop"}`

`mode` is `forward`, `back`, `cw`, `ccw`, `frontLeft`, `frontRight`, `backLeft`, or `backRight`. `speed` is 0 to 100. The older `forward` and `rotate` mix still works: `left = forward - rotate` and `right = forward + rotate`. Each wheel's invert flag is applied after the mix. A hold uses `"ms":0` and stops if no serial byte arrives for 400 ms.

## After phase 0

The same command lines can go through the phone once the wheels are calibrated. The phone will sit on the table and either use Bluetooth or a short USB cable to the ESP32, which is the setup your friend likely used. The laptop page stays the place you send moves. Camera frames and an off-the-shelf detection model come after that link works in both directions.
"# daq" 
