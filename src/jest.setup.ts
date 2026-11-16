// Jest global setup: import reflect-metadata so class-validator and
// class-transformer decorators work correctly in tests.
import "reflect-metadata";

// Mock @nestjs/event-emitter for Jest CommonJS test runner
jest.mock("@nestjs/event-emitter", () => {
  class EventEmitter2 {
    emit = jest.fn();
    on = jest.fn();
  }
  return {
    EventEmitter2,
    OnEvent: () => () => {},
    EventEmitterModule: {
      forRoot: () => ({
        module: class EventEmitterModule {},
        providers: [EventEmitter2],
        exports: [EventEmitter2],
      }),
    },
  };
});
