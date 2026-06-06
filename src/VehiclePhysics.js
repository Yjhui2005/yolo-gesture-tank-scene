import * as THREE from "three";

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const damp = (current, target, lambda, dt) =>
  THREE.MathUtils.lerp(current, target, 1 - Math.exp(-lambda * dt));

export class VehiclePhysics {
  constructor() {
    this.position = new THREE.Vector3();
    this.heading = 0;
    this.speed = 0;
    this.steer = 0;
    this.groundNormal = new THREE.Vector3(0, 1, 0);
    this.rideHeight = 0.08;
    this.radius = 1;

    this.mass = 42;
    this.engineForce = 122;
    this.brakeForce = 210;
    this.rollingResistance = 11;
    this.drag = 4.5;
    this.maxForwardSpeed = 7.5;
    this.maxReverseSpeed = 1.4;
    this.maxSteerAngle = THREE.MathUtils.degToRad(34);
    this.steerResponse = 9.5;
    this.wheelBase = 1.6;
  }

  configureFromVehicleSize(size) {
    const length = Math.max(size.x, size.z, 0.5);
    const width = Math.max(Math.min(size.x, size.z), 0.35);
    this.radius = Math.max(width, length) * 0.44;
    this.rideHeight = Math.max(0.035, size.y * 0.045);
    this.wheelBase = Math.max(0.8, length * 0.58);
    this.mass = clamp(length * width * 18, 34, 220);
    this.engineForce = clamp(this.mass * 3.15, 105, 520);
    this.brakeForce = clamp(this.mass * 5.2, 190, 900);
    this.maxForwardSpeed = clamp(length * 2.7, 5.2, 11.5);
  }

  reset(x, y, z, heading = 0) {
    this.position.set(x, y, z);
    this.heading = heading;
    this.speed = 0;
    this.steer = 0;
    this.groundNormal.set(0, 1, 0);
  }

  update(dt, input, ground, bounds) {
    dt = clamp(dt, 0, 0.05);

    const throttle = clamp(input.throttle ?? 0, -1, 1);
    const brake = clamp(input.brake ?? 0, 0, 1);
    const targetSteer = clamp(input.steer ?? 0, -1, 1);
    this.steer = damp(this.steer, targetSteer, this.steerResponse, dt);

    const brakeSign = Math.sign(this.speed || throttle || 1);
    const engineForce = throttle * this.engineForce;
    const brakeForce = brake * this.brakeForce * brakeSign;
    const dragForce = this.drag * this.speed * Math.abs(this.speed);
    const rollingForce = this.rollingResistance * this.speed;
    const acceleration =
      (engineForce - brakeForce - dragForce - rollingForce) / this.mass;

    this.speed += acceleration * dt;
    this.speed = clamp(this.speed, -this.maxReverseSpeed, this.maxForwardSpeed);

    if (brake > 0.75 && Math.abs(this.speed) < 0.16) {
      this.speed = 0;
    }

    const steerAngle = this.steer * this.maxSteerAngle;
    if (Math.abs(this.speed) > 0.01) {
      const angularVelocity =
        (this.speed / this.wheelBase) * Math.tan(steerAngle);
      this.heading += angularVelocity * dt;
    }

    this.position.x += Math.sin(this.heading) * this.speed * dt;
    this.position.z += Math.cos(this.heading) * this.speed * dt;

    if (bounds) {
      const margin = this.radius * 1.2;
      const minX = bounds.min.x + margin;
      const maxX = bounds.max.x - margin;
      const minZ = bounds.min.z + margin;
      const maxZ = bounds.max.z - margin;
      const nextX = clamp(this.position.x, minX, maxX);
      const nextZ = clamp(this.position.z, minZ, maxZ);
      if (nextX !== this.position.x || nextZ !== this.position.z) {
        this.position.x = nextX;
        this.position.z = nextZ;
        this.speed *= 0.25;
      }
    }

    if (ground) {
      const targetY = ground.point.y + this.rideHeight;
      this.position.y = damp(this.position.y, targetY, 18, dt);
      this.groundNormal.lerp(ground.normal, 1 - Math.exp(-12 * dt)).normalize();
    }
  }

  getForwardVector(target = new THREE.Vector3()) {
    return target.set(Math.sin(this.heading), 0, Math.cos(this.heading));
  }

  applyTo(object) {
    object.position.copy(this.position);

    const up = this.groundNormal.clone().normalize();
    const forward = this.getForwardVector(new THREE.Vector3());
    forward.projectOnPlane(up);
    if (forward.lengthSq() < 0.0001) {
      forward.set(Math.sin(this.heading), 0, Math.cos(this.heading));
    }
    forward.normalize();

    const right = new THREE.Vector3().crossVectors(up, forward).normalize();
    const correctedForward = new THREE.Vector3()
      .crossVectors(right, up)
      .normalize();
    const basis = new THREE.Matrix4().makeBasis(right, up, correctedForward);
    object.quaternion.setFromRotationMatrix(basis);
  }
}
