/*
================================================================================
  iMedic SaaS — Teleconsulta (BD TENANT, SQL Server)
================================================================================
  Sala Jitsi por turno + transcripción en texto. No se guarda audio.

  El back crea estas tablas solo en el primer uso si el usuario SQL tiene
  permiso de CREATE TABLE. Si no lo tiene, ejecutar este script en la base
  clínica del establecimiento. Idempotente.
================================================================================
*/

SET NOCOUNT ON;
GO

IF OBJECT_ID(N'dbo.imTeleconsulta', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.imTeleconsulta (
    IdTeleconsulta INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_imTeleconsulta PRIMARY KEY,
    IdTurno        INT            NOT NULL,
    Sala           NVARCHAR(120)  NOT NULL,
    Estado         NVARCHAR(20)   NOT NULL CONSTRAINT DF_imTeleconsulta_Estado DEFAULT N'PROGRAMADA',
    Profesional    INT            NULL,
    IDPaciente     INT            NULL,
    CreadoPor      INT            NULL,
    FechaCreacion  DATETIME2      NOT NULL CONSTRAINT DF_imTeleconsulta_Creacion DEFAULT SYSUTCDATETIME(),
    FechaInicio    DATETIME2      NULL,
    FechaFin       DATETIME2      NULL
  );
  CREATE UNIQUE INDEX UX_imTeleconsulta_IdTurno ON dbo.imTeleconsulta (IdTurno);
  PRINT 'Creada: dbo.imTeleconsulta';
END
ELSE
  PRINT 'OK: dbo.imTeleconsulta ya existe';
GO

IF OBJECT_ID(N'dbo.imTeleconsultaTranscripcion', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.imTeleconsultaTranscripcion (
    IdSegmento     BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_imTeleconsultaTranscripcion PRIMARY KEY,
    IdTeleconsulta INT            NOT NULL,
    Rol            NVARCHAR(20)   NOT NULL,
    Texto          NVARCHAR(MAX)  NOT NULL,
    Inicio         DATETIME2      NOT NULL,
    DuracionMs     INT            NULL,
    FechaAlta      DATETIME2      NOT NULL CONSTRAINT DF_imTeleconsultaTranscripcion_Alta DEFAULT SYSUTCDATETIME()
  );
  CREATE INDEX IX_imTeleconsultaTranscripcion_Tc ON dbo.imTeleconsultaTranscripcion (IdTeleconsulta, Inicio);
  PRINT 'Creada: dbo.imTeleconsultaTranscripcion';
END
ELSE
  PRINT 'OK: dbo.imTeleconsultaTranscripcion ya existe';
GO
